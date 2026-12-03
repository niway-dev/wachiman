delete from runs
where started_at < :cutoff
