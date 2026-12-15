import Foundation

@main
struct NotifierHealthTest {
    static func main() {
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
        print("Health alerts verified for three accounts and unknown directories")
    }
}
