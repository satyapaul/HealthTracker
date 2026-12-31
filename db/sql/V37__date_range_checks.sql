-- =============================================================================
-- V37 — range CHECK constraints on patient/follow-up dates and age.
--
-- SECURITY-SENSITIVE (PHI data integrity): needs human sign-off.
--
-- Problem: nothing stopped an absurd value such as date_of_operation
-- '40210-02-20' (PostgreSQL DATE accepts years up to 5874897) or age_years 999.
-- The API now validates these (shared checkIsoDate / isValidAgeYears); this adds
-- the database backstop for any write path that bypasses the API.
--
-- Rules: dates between 1900-01-01 and 2100-12-31; age_years between 0 and 120.
-- "Not in the future" is NOT a CHECK (NOW() is not immutable); the API enforces it.
--
-- NOT VALID: the constraint is enforced for every new INSERT/UPDATE but existing
-- rows are not scanned, so a legacy out-of-range row in an existing database does
-- not break the migration. Run ALTER TABLE ... VALIDATE CONSTRAINT after cleanup.
-- =============================================================================
ALTER TABLE patients
    ADD CONSTRAINT chk_patients_date_of_operation_range
        CHECK (date_of_operation BETWEEN DATE '1900-01-01' AND DATE '2100-12-31') NOT VALID;
ALTER TABLE patients
    ADD CONSTRAINT chk_patients_age_years_range
        CHECK (age_years BETWEEN 0 AND 120) NOT VALID;
ALTER TABLE follow_up_rows
    ADD CONSTRAINT chk_follow_up_rows_pp_date_range
        CHECK (pp_date BETWEEN DATE '1900-01-01' AND DATE '2100-12-31') NOT VALID;
