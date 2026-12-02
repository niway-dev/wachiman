update runs
set state = :failed
where id = :id and state = :pending
