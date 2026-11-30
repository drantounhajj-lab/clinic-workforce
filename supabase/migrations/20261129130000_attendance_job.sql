-- pg_cron is now enabled on the live project. The Nov 28 migration skipped the late-alert job
-- if pg_cron wasn't on yet, so (re)create it here: every 5 minutes. Safe to run again.
do $$
begin
  create extension if not exists pg_cron;
  if exists (select 1 from cron.job where jobname = 'attendance-check') then
    perform cron.unschedule('attendance-check');
  end if;
  perform cron.schedule('attendance-check', '*/5 * * * *', 'select app.check_attendance()');
exception when others then
  raise notice 'pg_cron not available (%): run app.check_attendance() on a schedule another way', sqlerrm;
end
$$;
