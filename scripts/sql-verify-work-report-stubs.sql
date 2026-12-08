-- Stubs for a throwaway database: only what the 2026-12-05e work-report
-- patch references (Supabase roles, employees, orders).
CREATE ROLE authenticated NOLOGIN;
CREATE ROLE anon NOLOGIN;
CREATE ROLE service_role NOLOGIN;

CREATE TABLE employees (id uuid PRIMARY KEY);
CREATE TABLE orders (id uuid PRIMARY KEY);
