select distinct runs.id as id
from runs
join calls on calls.run_id = runs.id
where runs.state = :failed and calls.state = :pending
