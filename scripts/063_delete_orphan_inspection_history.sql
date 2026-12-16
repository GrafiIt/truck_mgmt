-- 이미 삭제된 차량의 정기검사 이력을 정리합니다.
-- 차량 테이블에 없는 vehicle_id 만 삭제하며, 남아 있는 차량의 이력은 건드리지 않습니다.
-- Supabase SQL Editor에서 직접 실행하세요. 앱이 이 쿼리를 실행하지는 않습니다.

DO $$
DECLARE
  insp record;
  vehicles_table text;
  deleted_count bigint;
BEGIN
  FOR insp IN
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'drivermgm'
      AND table_name LIKE 'inspection_history\_%' ESCAPE '\'
  LOOP
    vehicles_table := replace(insp.table_name, 'inspection_history_', 'vehicles_');

    IF EXISTS (
      SELECT 1
      FROM information_schema.tables
      WHERE table_schema = 'drivermgm'
        AND table_name = vehicles_table
    ) THEN
      EXECUTE format(
        'DELETE FROM drivermgm.%I AS ih
         WHERE NOT EXISTS (
           SELECT 1 FROM drivermgm.%I AS v WHERE v.id = ih.vehicle_id
         )',
        insp.table_name,
        vehicles_table
      );
      GET DIAGNOSTICS deleted_count = ROW_COUNT;
      RAISE NOTICE '%: deleted % orphan inspection rows', insp.table_name, deleted_count;
    END IF;
  END LOOP;
END $$;
