-- Change payment_ledger immutability triggers from FOR EACH STATEMENT to FOR EACH ROW
-- so 0-row cascading FK checks (e.g., deleting unfunded contracts or milestones) do not
-- falsely trigger prevent_payment_ledger_mutation(), while preserving strict row-level
-- append-only enforcement on every existing payment_ledger record.

DROP TRIGGER IF EXISTS trg_prevent_payment_ledger_update ON public.payment_ledger;

CREATE TRIGGER trg_prevent_payment_ledger_update
    BEFORE UPDATE ON public.payment_ledger
    FOR EACH ROW
    EXECUTE FUNCTION public.prevent_payment_ledger_mutation();

DROP TRIGGER IF EXISTS trg_prevent_payment_ledger_delete ON public.payment_ledger;

CREATE TRIGGER trg_prevent_payment_ledger_delete
    BEFORE DELETE ON public.payment_ledger
    FOR EACH ROW
    EXECUTE FUNCTION public.prevent_payment_ledger_mutation();
