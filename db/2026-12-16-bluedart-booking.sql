-- 2026-12-16 — Blue Dart booking integration.
--
-- Adds 'bluedart' to the courier CHECK constraints on courier_credentials,
-- courier_shipments and courier_pickup_requests so Account Setup, booking
-- attempt logging, Track Shipments and Pickup Request can store Blue Dart
-- rows. Idempotent: safe to run more than once.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'courier_credentials'
  ) THEN
    ALTER TABLE courier_credentials DROP CONSTRAINT IF EXISTS courier_credentials_courier_check;
    ALTER TABLE courier_credentials
      ADD CONSTRAINT courier_credentials_courier_check
      CHECK (courier IN ('fedex', 'ups', 'aramex', 'delhivery', 'shiprocket', 'dhl', 'bluedart'));
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'courier_shipments'
  ) THEN
    ALTER TABLE courier_shipments DROP CONSTRAINT IF EXISTS courier_shipments_courier_check;
    ALTER TABLE courier_shipments
      ADD CONSTRAINT courier_shipments_courier_check
      CHECK (courier IN ('fedex', 'ups', 'aramex', 'delhivery', 'shiprocket', 'dhl', 'bluedart', 'other'));
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'courier_pickup_requests'
  ) THEN
    ALTER TABLE courier_pickup_requests DROP CONSTRAINT IF EXISTS courier_pickup_requests_courier_check;
    ALTER TABLE courier_pickup_requests
      ADD CONSTRAINT courier_pickup_requests_courier_check
      CHECK (courier IN ('fedex', 'ups', 'aramex', 'delhivery', 'shiprocket', 'dhl', 'bluedart'));
  END IF;
END $$;
