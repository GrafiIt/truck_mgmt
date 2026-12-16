import { NextRequest, NextResponse } from "next/server"
import { createAdminClient } from "@/lib/supabase/server"
import { sendInspectionReminderEmail } from "@/lib/resend"

// 기본값 (notification_thresholds 테이블에 설정이 없을 때 사용)
const DEFAULT_DAYS_DANGER = 180  // 빨간색 위험 (180일 이상)
const DEFAULT_DAYS_WARNING = 150 // 파란색 경고 (150일 이상)

// 차량 종류별 임계값 타입
interface InspectionThreshold {
  vehicle_type: string
  inspection_days_red: number
  inspection_days_blue: number
}

function daysBetween(dateStr: string): number {
  const target = new Date(dateStr)
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  return Math.floor((today.getTime() - target.getTime()) / (1000 * 60 * 60 * 24))
}

function toDateString(date: Date): string {
  return date.toISOString().split("T")[0]
}

function idKey(id: unknown): string {
  return String(id)
}

type VehicleRow = {
  id: number | string
  vehicle_number: string | null
  driver_name: string | null
  vehicle_type: string | null
}

async function fetchAllVehicles(
  supabase: Awaited<ReturnType<typeof createAdminClient>>,
  vehiclesTable: string,
): Promise<{ data: VehicleRow[] | null; error: { message: string } | null }> {
  const pageSize = 1000
  const rows: VehicleRow[] = []
  let from = 0
  let includeType = true

  while (true) {
    const { data, error } = await supabase
      .schema("drivermgm")
      .from(vehiclesTable)
      .select(includeType ? "id, vehicle_number, driver_name, vehicle_type" : "id, vehicle_number, driver_name")
      .order("id", { ascending: true })
      .range(from, from + pageSize - 1)

    if (error) {
      if (includeType && /vehicle_type/i.test(error.message ?? "")) {
        includeType = false
        from = 0
        rows.length = 0
        continue
      }
      return { data: null, error }
    }

    const page = data ?? []
    for (const row of page) {
      rows.push({
        id: row.id,
        vehicle_number: row.vehicle_number ?? null,
        driver_name: row.driver_name ?? null,
        vehicle_type: includeType ? (row.vehicle_type ?? null) : null,
      })
    }

    if (page.length < pageSize) break
    from += pageSize
  }

  return { data: rows, error: null }
}

export async function GET(request: NextRequest) {
  // CRON_SECRET 검증 — Vercel Cron은 Authorization: Bearer <secret> 헤더를 보냅니다
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret) {
    const authHeader = request.headers.get("authorization")
    if (authHeader !== `Bearer ${cronSecret}`) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }
  }

  const supabase = await createAdminClient()
  const today = toDateString(new Date())

  // 모든 회사(테넌트) 조회
  const { data: companies, error: companyError } = await supabase
    .schema("drivermgm")
    .from("master_user")
    .select("company_code, company_name")

  if (companyError || !companies || companies.length === 0) {
    console.error("[cron] Failed to fetch companies:", companyError)
    return NextResponse.json({ error: "Failed to fetch companies" }, { status: 500 })
  }

  const results: Record<string, { sent: number; skipped: number; errors: number }> = {}

  for (const company of companies) {
    const code = company.company_code
    const inspectionTable = `inspection_history_${code}`
    const vehiclesTable = `vehicles_${code}`

    results[code] = { sent: 0, skipped: 0, errors: 0 }

    // 최신 정기검사 기록 조회 (각 차량의 가장 최근 기록 1건)
    // inspection_date 기준으로 150일 이상 경과한 것만 필터링
    const { data: records, error: recordsError } = await supabase
      .schema("drivermgm")
      .from(inspectionTable)
      .select(`
        id,
        vehicle_id,
        inspection_date,
        email_1,
        email_2,
        last_email_sent_date
      `)
      .order("inspection_date", { ascending: false })

    if (recordsError) {
      console.error(`[cron] Failed to fetch inspection_history for ${code}:`, recordsError)
      results[code].errors++
      continue
    }

    if (!records || records.length === 0) {
      continue
    }

    // 차량별로 가장 최신 기록만 남기기
    // vehicle_id가 숫자/문자로 섞여 들어와도 같은 차량으로 본다.
    const latestByVehicle = new Map<string, (typeof records)[0]>()
    for (const record of records) {
      const key = idKey(record.vehicle_id)
      if (!latestByVehicle.has(key)) {
        latestByVehicle.set(key, record)
      }
    }

    // 차량 정보(번호, 기사명, 차량종류) 조회
    // id 타입이 숫자/문자로 섞여도 차량번호가 빠지지 않도록 문자열 키로 맞춘다.
    const { data: vehicles, error: vehiclesError } = await fetchAllVehicles(supabase, vehiclesTable)

    if (vehiclesError) {
      console.error(`[cron] Failed to fetch vehicles for ${code}:`, vehiclesError)
      results[code].errors++
      continue
    }

    const vehicleMap = new Map<string, { vehicle_number: string; driver_name: string | null; vehicle_type: string | null }>()
    for (const v of vehicles ?? []) {
      const plate = typeof v.vehicle_number === "string" ? v.vehicle_number.trim() : ""
      if (!plate) continue
      vehicleMap.set(idKey(v.id), {
        vehicle_number: plate,
        driver_name: v.driver_name,
        vehicle_type: v.vehicle_type,
      })
    }

    // 차량 종류별 정기검사 임계값 조회
    const { data: thresholds, error: thresholdsError } = await supabase
      .schema("drivermgm")
      .from("notification_thresholds")
      .select("vehicle_type, inspection_days_red, inspection_days_blue")

    if (thresholdsError) {
      console.error(`[cron] Failed to fetch notification_thresholds:`, thresholdsError)
    }

    // 차량 종류별 임계값 맵 생성 (조회 실패 시 빈 Map)
    const thresholdMap = new Map<string, { daysRed: number; daysBlue: number }>()
    for (const t of thresholds ?? []) {
      thresholdMap.set(t.vehicle_type, {
        daysRed: t.inspection_days_red ?? DEFAULT_DAYS_DANGER,
        daysBlue: t.inspection_days_blue ?? DEFAULT_DAYS_WARNING,
      })
    }

    for (const [vehicleId, record] of latestByVehicle.entries()) {
      // 수신 이메일이 없으면 스킵
      const recipients = [record.email_1, record.email_2].filter(
        (e): e is string => typeof e === "string" && e.trim().length > 0
      )
      if (recipients.length === 0) {
        results[code].skipped++
        continue
      }

      // 삭제된 차량은 vehicles 테이블에 없으므로 알람을 보내지 않는다.
      const vehicle = vehicleMap.get(idKey(vehicleId))
      if (!vehicle) {
        results[code].skipped++
        continue
      }

      // 차량 정보 및 차량 종류별 임계값 조회
      const vehicleType = vehicle.vehicle_type
      const threshold = vehicleType ? thresholdMap.get(vehicleType) : null
      const daysWarning = threshold?.daysBlue ?? DEFAULT_DAYS_WARNING
      const daysDanger = threshold?.daysRed ?? DEFAULT_DAYS_DANGER

      // 경과 일수 계산
      const daysSince = daysBetween(record.inspection_date)

      // 경고/위험 구간이 아니면 스킵 (차량 종류별 기준 적용)
      if (daysSince < daysWarning) {
        results[code].skipped++
        continue
      }

      // 오늘 이미 발송했으면 스킵 (중복 방지)
      if (record.last_email_sent_date === today) {
        results[code].skipped++
        continue
      }

      const level = daysSince >= daysDanger ? "danger" : "warning"

      try {
        await sendInspectionReminderEmail({
          to: recipients,
          vehicleNumber: vehicle.vehicle_number,
          driverName: vehicle?.driver_name ?? null,
          inspectionDate: record.inspection_date,
          daysSince,
          level,
        })

        // last_email_sent_date 업데이트
        const { error: updateError } = await supabase
          .schema("drivermgm")
          .from(inspectionTable)
          .update({ last_email_sent_date: today })
          .eq("id", record.id)

        if (updateError) {
          console.error(`[cron] Failed to update last_email_sent_date for record ${record.id}:`, updateError)
          results[code].errors++
        } else {
          results[code].sent++
        }
      } catch (emailError) {
        console.error(`[cron] Failed to send email for vehicle ${vehicleId} (${code}):`, emailError)
        results[code].errors++
      }
    }
  }

  console.log("[cron] inspection-reminder completed:", JSON.stringify(results))
  return NextResponse.json({ success: true, date: today, results })
}
