from mf05_lifecycle_sync import advisory_lock_wait_matches, blocked_query_matches


def _advisory_row():
    return {
        "waiter_pid": 101,
        "blocker_pid": 202,
        "blocking_pids": [202],
        "wait_event_type": "Lock",
        "wait_event": "advisory",
        "waiter_locktype": "advisory",
        "blocker_locktype": "advisory",
        "waiter_database": 16384,
        "blocker_database": 16384,
        "waiter_classid": 17,
        "blocker_classid": 17,
        "waiter_objid": 29,
        "blocker_objid": 29,
        "waiter_objsubid": 1,
        "blocker_objsubid": 1,
        "waiter_granted": False,
        "blocker_granted": True,
    }


def test_advisory_wait_requires_same_lock_and_expected_blocker():
    assert advisory_lock_wait_matches(_advisory_row(), 101, 202)


def test_advisory_wait_rejects_other_lock_types_and_lock_identities():
    row = _advisory_row()
    row["waiter_locktype"] = "relation"
    assert not advisory_lock_wait_matches(row, 101, 202)

    row = _advisory_row()
    row["waiter_objid"] += 1
    assert not advisory_lock_wait_matches(row, 101, 202)


def test_advisory_wait_rejects_unrelated_blocker():
    assert not advisory_lock_wait_matches(_advisory_row(), 101, 303)


def test_blocked_query_requires_expected_pid_blocker_wait_and_statement():
    row = {
        "pid": 101,
        "blocking_pids": [202],
        "wait_event_type": "Lock",
        "query": 'SELECT * FROM "ProductMapping" m FOR UPDATE',
    }
    assert blocked_query_matches(row, 101, 202, 'FROM "ProductMapping" m')
    assert not blocked_query_matches(row, 101, 303, 'FROM "ProductMapping" m')
    assert not blocked_query_matches(row, 101, 202, "INSERT INTO Insight")
