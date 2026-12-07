-- Punches added by the app itself (forgotten punch-out, forgotten end of lunch). On their own:
-- a new enum value can't be used in the transaction that adds it.
alter type public.punch_method add value if not exists 'auto';
