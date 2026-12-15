import Foundation

func nextVisibleCard(_ cards: [[String: Any]], excluding pendingAcknowledgements: Set<String>) -> [String: Any]? {
    cards.first { card in
        guard let noticeId = card["noticeId"] as? String else { return false }
        guard card["kind"] as? String == "ready_to_follow" else { return false }
        let acknowledged = card["acknowledgedAt"] != nil && !(card["acknowledgedAt"] is NSNull)
        return !acknowledged && !pendingAcknowledgements.contains(noticeId)
    }
}

func loadDismissedNotices(from url: URL) -> Set<String> {
    guard let data = try? Data(contentsOf: url),
          let ids = try? JSONDecoder().decode([String].self, from: data) else { return [] }
    return Set(ids)
}

func saveDismissedNotices(_ ids: Set<String>, to url: URL) throws {
    let data = try JSONEncoder().encode(ids.sorted())
    try data.write(to: url, options: [.atomic])
    try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
}

struct ReceptionDialogueLine {
    let caption: String
    let text: String
    let isReceipt: Bool
}

struct ReceptionCardPresentation {
    let accountName: String
    let customer: String
    let contact: String
    let openedAt: String
    let latestReplyStatus: String?
    let lines: [ReceptionDialogueLine]
    let completed: String
    let next: String
}

private func usefulPopupText(_ value: Any?) -> String? {
    guard let value = value as? String else { return nil }
    let text = value.trimmingCharacters(in: .whitespacesAndNewlines)
    if text.isEmpty || ["尚未记录客户文字原话", "原话未记录", "尚未记录客户文字开口", "开口时间未留存", "时间未记录", "本程序没有发送记录"].contains(text) { return nil }
    return text
}

private func popupTime(_ value: Any?) -> String {
    guard let ms = value as? NSNumber, ms.doubleValue > 0 else { return "时间未留存" }
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "zh_CN")
    formatter.timeZone = TimeZone(identifier: "Asia/Shanghai")
    formatter.dateFormat = "MM月dd日 HH:mm:ss"
    return formatter.string(from: Date(timeIntervalSince1970: ms.doubleValue / 1000))
}

func receptionCardPresentation(_ card: [String: Any]) -> ReceptionCardPresentation {
    let fields = card["fields"] as? [String: String] ?? [:]
    let timeline = card["timeline"] as? [String: Any] ?? [:]
    let details = card["details"] as? [String: Any] ?? [:]
    var lines: [ReceptionDialogueLine] = []
    let messages = timeline["messages"] as? [[String: Any]] ?? []
    var sentText = false, hasOurRecord = false
    var sentCards: [String] = []
    var latestReplyStatus: String?
    for message in messages {
        guard let text = usefulPopupText(message["text"]) else { continue }
        let time = popupTime(message["timeMs"])
        if message["role"] as? String == "customer" {
            latestReplyStatus = popupCustomerReplyStatus(message["replyStatus"] as? String)
            let status = latestReplyStatus.map { " · " + $0 } ?? ""
            lines.append(ReceptionDialogueLine(caption: "客户  " + time + status, text: text, isReceipt: false))
        } else if message["role"] as? String == "our" {
            hasOurRecord = true
            let confirmed = message["status"] as? String == "confirmed"
            if message["kind"] as? String == "card" {
                let label = ["企业微信名片", "报价留资卡", "微信名片"].contains(text) ? text : "卡片"
                let action = label == "企业微信名片" ? "发送名片" : "发送" + label
                if confirmed && message["isAfterLatestCustomer"] as? Bool == true && !sentCards.contains(action) {
                    sentCards.append(action)
                }
                let status = label + (confirmed ? "已发出" : "：" + popupSendStatus(message["status"] as? String))
                lines.append(ReceptionDialogueLine(caption: time, text: status, isReceipt: true))
            } else {
                sentText = sentText || (confirmed && message["isAfterLatestCustomer"] as? Bool == true)
                let status = confirmed ? "" : " · " + popupSendStatus(message["status"] as? String)
                lines.append(ReceptionDialogueLine(caption: "我方  " + time + status, text: text, isReceipt: false))
            }
        }
    }
    if !lines.contains(where: { $0.caption.hasPrefix("客户") }), let quote = usefulPopupText(timeline["customerText"]) ?? usefulPopupText(details["customerText"]) ?? usefulPopupText(details["customer_text"]) {
        let time = usefulPopupText(timeline["openedAt"]) ?? "时间未留存"
        lines.insert(ReceptionDialogueLine(caption: "客户  " + time, text: quote, isReceipt: false), at: 0)
    }
    if !hasOurRecord {
        if let saved = usefulPopupText(timeline["sentMessages"]) {
            lines.append(ReceptionDialogueLine(caption: "我方记录", text: saved, isReceipt: false))
        } else {
            lines.append(ReceptionDialogueLine(caption: "我方", text: "本程序没有保存发送记录", isReceipt: true))
        }
    }
    var completed: [String] = []
    if sentText { completed.append("回复客户") }
    completed += sentCards
    let contacts = details["contacts"] as? [[String: Any]] ?? []
    if contacts.contains(where: { $0["kind"] as? String == "wecom_added" && $0["verified"] as? Bool == true }) { completed.append("确认已加企微") }
    if completed.isEmpty, fields["我已完成"] == "已读取当前客户资料" { completed.append("已读取当前客户资料") }
    return ReceptionCardPresentation(
        accountName: usefulPopupText(card["accountName"]) ?? "未记录",
        customer: usefulPopupText(fields["客户"]) ?? "客户名称未留存",
        contact: usefulPopupText(fields["联系方式"]) ?? "尚未获得联系方式",
        openedAt: usefulPopupText(timeline["openedAt"]) ?? "开口时间未留存",
        latestReplyStatus: latestReplyStatus,
        lines: lines,
        completed: completed.isEmpty ? "尚无已确认操作" : completed.joined(separator: "、"),
        next: usefulPopupText(fields["下一步"]) ?? "查看客户情况"
    )
}

private func popupCustomerReplyStatus(_ status: String?) -> String? {
    switch status {
    case "confirmed": return "已回复"
    case "uncertain": return "回复待核实"
    case "failed": return "回复发送失败"
    case "prepared": return "回复尚未发送"
    case "no_record": return "本程序无回复记录"
    case "unknown": return "回复关联未核实"
    default: return nil
    }
}

private func popupSendStatus(_ status: String?) -> String {
    switch status {
    case "failed": return "发送失败"
    case "prepared": return "尚未提交"
    default: return "未确认发出"
    }
}

func loadPendingAcknowledgements(from url: URL) -> Set<String> {
    guard let data = try? Data(contentsOf: url),
          let request = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [] }
    return Set(request["noticeIds"] as? [String] ?? [request["noticeId"] as? String].compactMap { $0 })
}

struct ReceptionHealthAlert {
    let accountName: String
    let kind: String
    let title: String
    let action: String
    let lastRead: Date?

    var incidentID: String {
        (kind == "auth_required" ? "login:" : "service:") + readKey
    }

    var readKey: String { lastRead.map { String($0.timeIntervalSince1970) } ?? "none" }
}

private func healthAccount(_ runtimeName: String?) -> (name: String, launcher: String?) {
    switch runtimeName {
    case ".runtime": return ("运去哪海外仓", "重新登录小红书.command")
    case ".runtime-yqn": return ("运去哪（YQN）海外仓", "登录运去哪YQN海外仓.command")
    case ".runtime-yunquna": return ("运去哪", "登录运去哪.command")
    default: return ("未识别", nil)
    }
}

private func healthDate(_ raw: Any?) -> Date? {
    guard let value = raw as? String else { return nil }
    let clock = ISO8601DateFormatter()
    clock.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let parsed = clock.date(from: value) { return parsed }
    clock.formatOptions = [.withInternetDateTime]
    return clock.date(from: value)
}

func receptionHealthAlert(_ status: [String: Any], runtimeName: String? = nil, now: Date = Date(), notifierLaunch: Date? = nil) -> ReceptionHealthAlert? {
    guard status["armed"] as? Bool == true else { return nil }
    let account = healthAccount(runtimeName)
    let lastRead = healthDate(status["last_successful_sidebar_read_at"])
    let issue: (String, String, String)
    if status["error"] as? String == "auth_required" {
        let action = account.launcher.map { "请双击项目目录里的“" + $0 + "”，用上方账号扫码登录。" }
            ?? "暂时无法确认是哪个账号，请先核对接待自检结果。"
        issue = ("auth_required", "紧急：小红书登录失效，自动接待已停止", action)
    } else if status["running"] as? Bool == false {
        // The old worker's intentional stop may still be on disk before the first read.
        if status["send_state"] as? String == "stopped", let launch = notifierLaunch,
           let recorded = healthDate(status["recorded_at_utc"]), recorded < launch,
           now.timeIntervalSince(launch) < 30 { return nil }
        issue = ("worker_stopped", "紧急：小红书自动接待已停止", "自动回复已暂停，可能漏回客户。")
    } else if healthDate(status["last_tick_at_utc"]).map({ now.timeIntervalSince($0) > 90 }) ?? true {
        issue = ("heartbeat_stalled", "小红书私信读取异常", "已超过 90 秒无法确认接待是否正常。")
    } else if lastRead.map({ now.timeIntervalSince($0) > 90 }) ?? true {
        // A new worker may need time to finish its initial read.
        if lastRead == nil, let started = healthDate(status["started_at_utc"]), now.timeIntervalSince(started) <= 90 { return nil }
        issue = ("sidebar_stalled", "紧急：小红书消息读取中断", "超过 90 秒没能读取私信，可能漏回客户。")
    } else { return nil }
    return ReceptionHealthAlert(accountName: account.name, kind: issue.0, title: issue.1, action: issue.2, lastRead: lastRead)
}

// One file per account. Only a visible notification consumes an incident.
// A login problem always takes priority over a service interruption.
struct ReceptionHealthGate {
    private let file: URL
    private var sent: Set<String>
    private var first: (account: String, start: String, tick: Date, read: Date, at: Date)?
    private var stoppedSince: Date?
    private var failedStart: (account: String, launch: Date, tick: Date, read: Date?)?
    private var failedRead: (account: String, start: String, tick: Date, at: Date)?
    private var retrySaveAt: Date?
    private(set) var shouldClose = false

    init(file: URL) {
        self.file = file
        self.sent = loadDismissedNotices(from: file)
    }

    private mutating func persist() {
        do {
            try saveDismissedNotices(sent, to: file)
            retrySaveAt = nil
        } catch {
            retrySaveAt = Date().addingTimeInterval(5)
        }
    }

    mutating func presented(_ alert: ReceptionHealthAlert) {
        sent = alert.kind == "auth_required" ? ["v2:login"] : ["v2:service"]
        persist()
    }

    mutating func next(_ status: [String: Any], runtimeName: String? = nil,
                       now: Date = Date(), notifierLaunch: Date? = nil) -> ReceptionHealthAlert? {
        shouldClose = false
        if let retry = retrySaveAt, now >= retry { persist() }
        let alert = receptionHealthAlert(status, runtimeName: runtimeName, now: now, notifierLaunch: notifierLaunch)
        guard let alert else {
            stoppedSince = nil
            failedStart = nil
            failedRead = nil
            if !sent.isEmpty { observeRecovery(status, now: now) }
            return nil
        }
        first = nil
        // Existing dismissals used the symptom and the last successful read.
        let login = alert.kind == "auth_required"
        if sent.contains(where: { old in
            let kinds = login ? ["auth_required"] : ["heartbeat_stalled", "sidebar_stalled", "worker_stopped"]
            return kinds.contains { old == $0 + ":" + alert.readKey }
        }) { presented(alert) }
        if sent.contains("v2:login") { return nil }
        if login {
            stoppedSince = nil
            failedStart = nil
            failedRead = nil
            return alert
        }

        // Preflight checks have their own escalation policy. An old snapshot
        // alone is never evidence that reception has stopped.
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Asia/Shanghai")!
        if (9..<18).contains(calendar.component(.hour, from: now)) {
            shouldClose = true
            stoppedSince = nil
            failedStart = nil
            failedRead = nil
            return nil
        }
        if sent.contains("v2:service") { return nil }
        // A replacement can acquire the lock immediately but fail to open
        // the inbox again. Require two distinct, fresh failures in this shift.
        if alert.kind == "worker_stopped", status["send_state"] as? String != "stopped",
           let error = status["error"] as? String, !error.isEmpty,
           let account = status["account_id"] as? String, !account.isEmpty,
           let launch = healthDate(status["started_at_utc"]),
           let tick = healthDate(status["last_tick_at_utc"]), tick >= launch,
           (0...15).contains(now.timeIntervalSince(tick)),
           !(9..<18).contains(calendar.component(.hour, from: tick)) {
            if let old = failedStart, old.account == account, old.read == alert.lastRead,
               launch > old.launch, (5...180).contains(tick.timeIntervalSince(old.tick)),
               now.timeIntervalSince(alert.lastRead ?? old.tick) >= 90 {
                return alert
            }
            if failedStart?.account != account || failedStart?.read != alert.lastRead ||
                failedStart.map({ tick.timeIntervalSince($0.tick) > 180 }) != false {
                failedStart = (account, launch, tick, alert.lastRead)
            }
        }
        if ownerAbsent() {
            failedRead = nil
            guard let since = stoppedSince else { stoppedSince = now; return nil }
            guard now.timeIntervalSince(since) >= 30 else { return nil }
            return ReceptionHealthAlert(accountName: alert.accountName, kind: "worker_stopped",
                title: "小红书自动接待已停止", action: "后台未能恢复，可能漏回客户。", lastRead: alert.lastRead)
        }
        stoppedSince = nil
        guard alert.kind == "sidebar_stalled", status["running"] as? Bool == true,
              let error = status["error"] as? String, !error.isEmpty,
              let account = status["account_id"] as? String, !account.isEmpty,
              let start = status["started_at_utc"] as? String, let launch = healthDate(start),
              let tick = healthDate(status["last_tick_at_utc"]), tick >= launch,
              (0...15).contains(now.timeIntervalSince(tick)),
              (status["reply_window"] as? [String:Any])?["allowed"] as? Bool != false else {
            failedRead = nil
            return nil
        }
        guard let sample = failedRead, sample.account == account, sample.start == start,
              now.timeIntervalSince(sample.at) <= 15 else {
            failedRead = (account, start, tick, now)
            return nil
        }
        guard now.timeIntervalSince(sample.at) >= 5, tick > sample.at, tick > sample.tick else { return nil }
        return alert
    }

    // Check only this account's runtime lock. Signal zero performs an
    // existence check. An inaccessible or malformed file proves nothing.
    private func ownerAbsent() -> Bool {
        let lock = file.deletingLastPathComponent().appendingPathComponent("reception-v2.lock")
        do {
            let data = try Data(contentsOf: lock)
            guard let owner = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let pid = owner["pid"] as? Int32, pid > 1 else { return false }
            return kill(pid, 0) != 0 && errno == ESRCH
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
            return true
        } catch { return false }
    }

    private mutating func observeRecovery(_ status: [String: Any], now: Date) {
        guard status["armed"] as? Bool == true, status["running"] as? Bool == true,
              status["error"] is NSNull,
              let account = status["account_id"] as? String, !account.isEmpty,
              let start = status["started_at_utc"] as? String, let launch = healthDate(start),
              let tick = healthDate(status["last_tick_at_utc"]),
              let read = healthDate(status["last_successful_sidebar_read_at"]),
              [tick, read].allSatisfy({ $0 >= launch && (0...15).contains(now.timeIntervalSince($0)) }) else {
            first = nil
            return
        }
        guard let sample = first, sample.account == account, sample.start == start,
              now.timeIntervalSince(sample.at) <= 15 else {
            first = (account, start, tick, read, now)
            return
        }
        guard now.timeIntervalSince(sample.at) >= 5, tick > sample.at, read > sample.at,
              tick > sample.tick, read > sample.read else { return }
        first = nil
        shouldClose = true
        sent.removeAll()
        persist()
    }
}
