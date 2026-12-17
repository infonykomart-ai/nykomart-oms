-- Rollback for db/2026-12-17-unified-work-tracer.sql.
-- Drops only the new Unified Work Tracer tables; existing tables are untouched.
-- Take a backup before running. Safe to re-run.

BEGIN;
DROP TABLE IF EXISTS time_calculation_records;
DROP TABLE IF EXISTS work_block_audit_logs;
DROP TABLE IF EXISTS learning_rules;
DROP TABLE IF EXISTS employee_correction_feedback;
DROP TABLE IF EXISTS work_confirmations;
DROP TABLE IF EXISTS work_block_evidence;
DROP TABLE IF EXISTS work_block_outputs;
DROP TABLE IF EXISTS work_block_skus;
DROP TABLE IF EXISTS work_blocks;
DROP TABLE IF EXISTS work_sessions;
DROP TABLE IF EXISTS activity_rules;
DROP TABLE IF EXISTS portal_mappings;
COMMIT;
