import Foundation

@main
struct NotifierHealthTest {
    static func main() throws {
        let now = Date(timeIntervalSince1970: 1_795_000_000)
        let clock = ISO8601DateFormatter()
        let fresh = clock.string(from: now)
        let stale = clock.string(from: now.addingTimeInterval(-120))
        let healthy: [String: Any] = ["armed": true, "running": true,
            "last_tick_at_utc": fresh, "last_successful_sidebar_read_at": fresh]
        precondition(receptionHealthAlert(healthy, now: now) == nil)
        var status = healthy
        status["error"] = "auth_required"
        status["running"] = false
        precondition(receptionHealthAlert(status, now: now)?.kind == "auth_required")
        let slots = [
            (".runtime", "运去哪海外仓", "重新登录小红书.command"),
            (".runtime-yqn", "运去哪（YQN）海外仓", "登录运去哪YQN海外仓.command"),
            (".runtime-yunquna", "运去哪", "登录运去哪.command")
        ]
        for (dir, name, launcher) in slots {
            let alert = receptionHealthAlert(status, runtimeName: dir, now: now)!
            precondition(alert.accountName == name)
            precondition(alert.action.contains("“" + launcher + "”"))
            precondition(slots.allSatisfy { $0.2 == launcher || !alert.action.contains($0.2) })
        }
        for unknown in [nil, ".runtime-other", ".runtime-yqn-backup"] {
            let alert = receptionHealthAlert(status, runtimeName: unknown, now: now)!
            precondition(alert.accountName == "未识别" && !alert.action.contains(".command"))
        }
        status = healthy
        status["last_tick_at_utc"] = stale
        status["last_successful_sidebar_read_at"] = stale
        let outage = receptionHealthAlert(status, now: now)!
        precondition(!outage.title.contains("心跳"))
        status["last_tick_at_utc"] = fresh
        precondition(receptionHealthAlert(status, now: now)?.incidentID == outage.incidentID)
        status = healthy
        status["last_tick_at_utc"] = stale
        precondition(receptionHealthAlert(status, now: now)?.kind == "heartbeat_stalled")
        status = healthy
        status["last_successful_sidebar_read_at"] = stale
        precondition(receptionHealthAlert(status, now: now)?.kind == "sidebar_stalled")
        status = healthy
        status["running"] = false
        status["send_state"] = "stopped"
        precondition(receptionHealthAlert(status, now: now)?.kind == "worker_stopped")
        precondition(receptionHealthAlert(status, runtimeName: ".runtime-yqn", now: now)?.accountName == "运去哪（YQN）海外仓")
        status["recorded_at_utc"] = stale
        let launch = now.addingTimeInterval(-1)
        precondition(receptionHealthAlert(status, now: now, notifierLaunch: launch) == nil)
        precondition(receptionHealthAlert(status, now: now.addingTimeInterval(16), notifierLaunch: launch) == nil)
        precondition(receptionHealthAlert(status, now: now.addingTimeInterval(29), notifierLaunch: launch)?.kind == "worker_stopped")
        status["recorded_at_utc"] = fresh
        precondition(receptionHealthAlert(status, now: now, notifierLaunch: launch)?.kind == "worker_stopped")
        status["error"] = "auth_required"
        status["recorded_at_utc"] = stale
        precondition(receptionHealthAlert(status, now: now, notifierLaunch: launch)?.kind == "auth_required")
        // The same incident may be reported as three different errors.
        var stopped = healthy
        stopped["running"] = false
        stopped["last_successful_sidebar_read_at"] = stale
        precondition(receptionHealthAlert(stopped, now: now)?.incidentID == outage.incidentID)
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let file = dir.appendingPathComponent("alerts.json")
        var gate = ReceptionHealthGate(file: file)
        let evening = clock.date(from: "2026-12-15T10:00:00Z")!
        let daytime = evening.addingTimeInterval(-3600 * 2)
        let broken: [String: Any] = ["armed":true,"running":true,"last_tick_at_utc":stale,
                                     "last_successful_sidebar_read_at":stale]
        func good(_ offset: Double) -> [String: Any] {
            let updated = clock.string(from: evening.addingTimeInterval(offset))
            return ["armed":true,"running":true,"error":NSNull(),"account_id":"test","started_at_utc":fresh,
                    "last_tick_at_utc":updated,"last_successful_sidebar_read_at":updated]
        }
        precondition(gate.next(broken, now: daytime) == nil)
        let original = gate.next(broken, now: evening)!
        precondition(gate.next(broken, now: evening) != nil, "an invisible panel must not consume the alert")
        gate.presented(original)
        let attrs = try FileManager.default.attributesOfItem(atPath: file.path)
        precondition(attrs[.posixPermissions] as? Int == 0o600)
        gate = ReceptionHealthGate(file: file)
        precondition(gate.next(stopped, now: evening) == nil)
        var other = ReceptionHealthGate(file: dir.appendingPathComponent("other.json"))
        precondition(other.next(broken, now: evening) != nil)
        var auth = stopped
        auth["error"] = "auth_required"
        let escalation = gate.next(auth, now: evening)!
        precondition(escalation.kind == "auth_required")
        gate.presented(escalation)
        gate = ReceptionHealthGate(file:file)
        precondition(gate.next(auth, now: evening) == nil)
        precondition(other.next(auth, now: daytime)?.kind == "auth_required")
        // One good read, a repeated snapshot or a new process alone cannot rearm.
        _ = gate.next(good(0), now: evening)
        _ = gate.next(good(0), now: evening.addingTimeInterval(6))
        var changed = good(7)
        changed["started_at_utc"] = "different"
        _ = gate.next(changed, now: evening.addingTimeInterval(7))
        precondition(gate.next(auth, now: evening.addingTimeInterval(8)) == nil)
        _ = gate.next(good(10), now: evening.addingTimeInterval(10))
        _ = gate.next(good(16), now: evening.addingTimeInterval(16))
        precondition(gate.shouldClose && loadDismissedNotices(from: file).isEmpty)
        precondition(gate.next(broken, now: evening.addingTimeInterval(17)) != nil)
        gate.presented(original)
        _ = gate.next(good(20), now: evening.addingTimeInterval(30))
        _ = gate.next(good(21), now: evening.addingTimeInterval(35))
        precondition(!gate.shouldClose, "two old snapshots do not prove recovery")
        var beforeLaunch = good(37)
        beforeLaunch["started_at_utc"] = clock.string(from: evening.addingTimeInterval(38))
        _ = gate.next(beforeLaunch, now: evening.addingTimeInterval(39))
        precondition(!gate.shouldClose)
        let blocked = dir.appendingPathComponent("missing/alert.json")
        var retry = ReceptionHealthGate(file: blocked)
        retry.presented(original)
        try FileManager.default.createDirectory(at: blocked.deletingLastPathComponent(), withIntermediateDirectories: true)
        precondition(retry.next(broken, now: Date().addingTimeInterval(10)) == nil)
        precondition(!loadDismissedNotices(from: blocked).isEmpty)
        var restart = ReceptionHealthGate(file: dir.appendingPathComponent("restart.json"))
        var brief = good(0)
        brief["running"] = false
        brief["recorded_at_utc"] = clock.string(from: evening)
        precondition(restart.next(brief, now: evening) == nil)
        brief["recorded_at_utc"] = clock.string(from: evening.addingTimeInterval(29))
        precondition(restart.next(brief, now: evening.addingTimeInterval(30))?.kind == "worker_stopped")
        let checkTime = daytime.addingTimeInterval(3600)
        precondition(other.next(broken, now: checkTime)?.kind == "heartbeat_stalled")
        print("Per-account alert deduplication, persistence, escalation and verified rearming passed")
        print("Health alerts verified for three accounts and unknown directories")
    }
}
