"""Pure predicates shared by MF05 lifecycle integration synchronization tests."""


def advisory_lock_wait_matches(row: dict, waiter_pid: int, blocker_pid: int) -> bool:
    """Accept only a PostgreSQL advisory wait on the exact blocker and lock identity."""
    identity = ("database", "classid", "objid", "objsubid")
    return (
        row.get("waiter_pid") == waiter_pid
        and row.get("blocker_pid") == blocker_pid
        and row.get("blocker_pid") in (row.get("blocking_pids") or ())
        and row.get("wait_event_type") == "Lock"
        and row.get("wait_event") == "advisory"
        and row.get("waiter_locktype") == "advisory"
        and row.get("blocker_locktype") == "advisory"
        and row.get("waiter_granted") is False
        and row.get("blocker_granted") is True
        and tuple(row.get(f"waiter_{field}") for field in identity)
        == tuple(row.get(f"blocker_{field}") for field in identity)
    )


def blocked_query_matches(row: dict, waiter_pid: int, blocker_pid: int, query_fragment: str) -> bool:
    query = row.get("query") or ""
    return (
        row.get("pid") == waiter_pid
        and blocker_pid in (row.get("blocking_pids") or ())
        and row.get("wait_event_type") == "Lock"
        and query_fragment.casefold() in query.casefold()
    )
