-- Break punches (Nov 28). On their own: a new enum value can't be used in the transaction that adds it.
alter type public.punch_kind add value if not exists 'break_start';
alter type public.punch_kind add value if not exists 'break_end';
