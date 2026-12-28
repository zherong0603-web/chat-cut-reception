import AppKit
import Foundation

private let queueName = "reception-v2-notification-queue.json"
private let ackRequestName = "reception-v2-notification-ack-request.json"

private func runtimeDirectory() -> URL {
    let args = CommandLine.arguments
    if let index = args.firstIndex(of: "--runtime"), index + 1 < args.count {
        return URL(fileURLWithPath: args[index + 1], isDirectory: true)
    }
    return URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent(".runtime", isDirectory: true)
}

final class CardPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

private final class TopDownView: NSView {
    override var isFlipped: Bool { true }
}

private final class CardButton: NSButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private let runtime: URL
    init(runtime: URL = runtimeDirectory()) {
        self.runtime = runtime
        super.init()
    }
    var panel: CardPanel?
    private var timer: Timer?
    private let notifierLaunch = Date()
    private var healthPanel: CardPanel?
    private lazy var healthGate = ReceptionHealthGate(file: dismissalURL)
    private var dismissalURL: URL { runtime.appendingPathComponent("reception-v2-health-alert-dismissed.json") }
    var currentId: String?
    private var currentRevision: Data?
    var expandedRecord = false
    private var dismissedIds = Set<String>()
    private var pendingAcknowledgements = Set<String>()

    func applicationDidFinishLaunching(_ notification: Notification) {
        dismissedIds = loadDismissedNotices(from: runtime.appendingPathComponent("reception-v2-dismissed-notices.json"))
        pendingAcknowledgements = loadPendingAcknowledgements(from: ackRequestURL)
        NSApp.setActivationPolicy(.accessory)
        if CommandLine.arguments.contains("--scan-only") { showLoginPanel(); return }
        if let output = ProcessInfo.processInfo.environment["RECEPTION_POPUP_PREVIEW"] {
            guard let card = cards().first(where: {
                guard let id = ProcessInfo.processInfo.environment["RECEPTION_POPUP_NOTICE_ID"] else { return true }
                return $0["noticeId"] as? String == id
            }) else {
                NSApp.terminate(nil)
                return
            }
            expandedRecord = ProcessInfo.processInfo.environment["RECEPTION_POPUP_EXPANDED"] == "1"
            let preview = makePanel(card: card)
            if let view = preview.contentView, let bitmap = view.bitmapImageRepForCachingDisplay(in: view.bounds) {
                view.cacheDisplay(in: view.bounds, to: bitmap)
                if let png = bitmap.representation(using: .png, properties: [:]) {
                    try? png.write(to: URL(fileURLWithPath: output))
                }
            }
            NSApp.terminate(nil)
            return
        }
        timer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.refresh() }
        }
        refresh()
    }

    private var queueURL: URL { runtime.appendingPathComponent(queueName) }
  private var ackRequestURL: URL { runtime.appendingPathComponent(ackRequestName) }

    private func cards() -> [[String: Any]] {
        guard let data = try? Data(contentsOf: queueURL),
              let value = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else { return [] }
        return value
    }

    private func requestAcknowledgement(_ id: String) -> Bool {
        var ids = pendingAcknowledgements
        ids.formUnion(loadPendingAcknowledgements(from: ackRequestURL))
        ids.insert(id)
        guard let data = try? JSONSerialization.data(withJSONObject: ["noticeIds": ids.sorted()], options: []) else { return false }
        let temp = ackRequestURL.path + ".swift.tmp"
        do {
            try data.write(to: URL(fileURLWithPath: temp), options: [.atomic])
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: temp)
            if FileManager.default.fileExists(atPath: ackRequestURL.path) { try FileManager.default.removeItem(at: ackRequestURL) }
            try FileManager.default.moveItem(atPath: temp, toPath: ackRequestURL.path)
            pendingAcknowledgements.insert(id)
            return true
        } catch { return false }
    }

    private var scanSlot: String? {
        [".runtime":"main", ".runtime-yqn":"yqn", ".runtime-yunquna":"yunquna"][runtime.lastPathComponent]
    }

    @objc private func showScan(_ sender: NSButton) {
        guard scanSlot != nil else { return }
        let viewer = Process()
        viewer.executableURL = URL(fileURLWithPath: CommandLine.arguments[0])
        viewer.arguments = ["--runtime", runtime.path, "--scan-only"]
        do {
            try viewer.run()
            healthPanel?.orderOut(nil)
            healthPanel = nil
        } catch { sender.title = "重试扫码" }
    }

    private var scanImage = NSImageView()
    private var scanMessage = NSTextField(labelWithString: "")
    private var scanStart = Date()
    private var scanTask: Process?
    private var retry = CardButton()
    private func showLoginPanel() {
        guard scanSlot != nil else { NSApp.terminate(nil); return }
        let name = healthAccount(runtime.lastPathComponent).name
        let alert = ReceptionHealthAlert(accountName: name, kind: "scan", title: "扫码恢复私信接待", action: "", lastRead: nil)
        let window = makeHealthPanel(alert)
        healthPanel = window
        window.setFrame(NSRect(x: window.frame.minX, y: window.frame.maxY-388, width: 430, height: 388), display: false)
        let view = NSView(frame: NSRect(x: 0,y: 0,width: 430,height: 388))
        window.contentView = view
        let heading = NSTextField(labelWithString: name)
        heading.font = .boldSystemFont(ofSize: 17)
        heading.frame = NSRect(x: 20,y: 345,width: 310,height: 25)
        let close = CardButton(title: "关闭 ×",target: self,action: #selector(endScanView))
        close.frame = NSRect(x: 330,y: 343,width: 84,height: 30)
        scanImage.frame = NSRect(x: 95,y: 91,width: 240,height: 240)
        scanImage.imageScaling = .scaleProportionallyUpOrDown
        scanMessage.frame = NSRect(x: 10,y: 50,width: 410,height: 30)
        scanMessage.alignment = .center
        retry = CardButton(title: "重新获取二维码", target: self, action: #selector(startScan))
        retry.frame = NSRect(x: 125,y: 12,width: 180,height: 32)
        for item in [heading,close,scanImage,scanMessage,retry] as [NSView] { view.addSubview(item) }
        window.orderFrontRegardless()
        startScan()
        timer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.updateScan(name) }
        }
    }

    @objc private func endScanView() { NSApp.terminate(nil) }

    @objc private func startScan() {
        guard let slot = scanSlot, scanTask?.isRunning != true else { return }
        scanStart = Date()
        retry.isHidden = true
        scanMessage.stringValue = "正在获取二维码…"
        let task = Process()
        let root = runtime.deletingLastPathComponent()
        task.currentDirectoryURL = root
        task.executableURL = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node")
        task.arguments = [root.appendingPathComponent("reception_v2/scan-login.mjs").path,slot]
        task.standardOutput = FileHandle.nullDevice
        scanTask = task
        do { try task.run() } catch { scanMessage.stringValue = "无法获取二维码，请重试"; retry.isHidden = false }
    }

    private func updateScan(_ name: String) {
        let folder = runtime.appendingPathComponent("login-qr")
        scanImage.image = nil
        let age = Date().timeIntervalSince(scanStart)
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime,.withFractionalSeconds]
        if let bytes = try? Data(contentsOf: folder.appendingPathComponent("status.json")),
           let state = try? JSONSerialization.jsonObject(with: bytes) as? [String:Any],
           state["name"] as? String == name,
           let at = formatter.date(from: state["at"] as? String ?? ""),
           Date().timeIntervalSince(at) < 900, at <= Date() {
            let phase = state["phase"] as? String
            if (phase == "recovered" || phase == "read_only_recovered") && at >= scanStart {
                endScanView(); return
            }
            if phase == "not_required" && at >= scanStart {
                scanMessage.stringValue = "当前无需扫码，正在复核接待状态"
                retry.isHidden = true
                if Date().timeIntervalSince(at) > 5 { endScanView() }
                return
            }
            if let lock = try? Data(contentsOf: folder.appendingPathComponent("reception-v2.lock")),
               let owner = try? JSONSerialization.jsonObject(with: lock) as? [String:Any],
               let pid = state["pid"] as? Int32, pid > 0, owner["pid"] as? Int32 == pid, kill(pid,0) == 0 {
                if phase == "waiting", let data = try? Data(contentsOf: folder.appendingPathComponent("scan.png")), let image = NSImage(data:data) {
                    scanImage.image = image
                    scanMessage.stringValue = "用小红书 App 扫码，手机上点确认。过期自动换码"
                    retry.isHidden = true
                    return
                }
                if ["preparing","refreshing","verifying"].contains(phase ?? "") {
                    scanMessage.stringValue = phase == "verifying" ? "正在确认私信能否正常读取…" : "正在更新二维码…"
                    return
                }
            }
        }
        if age > 12 { scanMessage.stringValue = "还没确认恢复，请重新获取二维码"; retry.isHidden = false }
    }

    private func refreshHealthAlert() {
        let url = runtime.appendingPathComponent("reception-v2-health.json")
        guard let data = try? Data(contentsOf: url),
              let status = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
        guard let alert = healthGate.next(status, runtimeName: runtime.lastPathComponent, notifierLaunch: notifierLaunch) else {
            if healthGate.shouldClose {
                healthPanel?.orderOut(nil)
                healthPanel = nil
            }
            return
        }
        healthPanel?.orderOut(nil)
        healthPanel = makeHealthPanel(alert)
        healthPanel?.orderFrontRegardless()
        if healthPanel?.isVisible == true {
            healthGate.presented(alert)
            NSSound(named: NSSound.Name("Glass"))?.play()
            let event = "reception_health_alert_visible " + alert.kind + "\n"
            FileHandle.standardError.write(Data(event.utf8))
        }
    }

    func makeHealthPanel(_ alert: ReceptionHealthAlert) -> CardPanel {
        let bounds = NSRect(x: 0, y: 0, width: 430, height: 206)
        let window = CardPanel(contentRect: bounds, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        window.setFrameOrigin(NSPoint(x: screen.maxX - bounds.width - 24, y: screen.maxY - bounds.height - 24))
        window.level = .statusBar
        window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        window.appearance = NSAppearance(named: .aqua)
        window.backgroundColor = .white
        window.hasShadow = true
        let content = NSView(frame: bounds)
        window.contentView = content
        let title = NSTextField(labelWithString: alert.title)
        title.font = .boldSystemFont(ofSize: 17)
        title.textColor = .systemRed
        title.frame = NSRect(x: 18, y: 162, width: 394, height: 25)
        content.addSubview(title)
        let account = NSTextField(labelWithString: "小红书账号  " + alert.accountName)
        account.font = .systemFont(ofSize: 14, weight: .semibold)
        account.frame = NSRect(x: 18, y: 129, width: 394, height: 23)
        content.addSubview(account)
        let time = DateFormatter()
        time.timeZone = TimeZone(identifier: "Asia/Shanghai")
        time.dateFormat = "MM-dd HH:mm:ss"
        let lastRead = alert.lastRead.map(time.string(from:)) ?? "暂无记录"
        let message = NSTextField(wrappingLabelWithString: "最后成功读取  " + lastRead + "\n" + alert.action)
        message.frame = NSRect(x: 18, y: 56, width: 394, height: 61)
        if alert.kind == "auth_required", scanSlot != nil, healthAccount(runtime.lastPathComponent).name == alert.accountName {
            message.stringValue = "最后成功读取  " + lastRead + "\n点下方按钮，用这个账号的小红书 App 扫码确认。"
            let scan = CardButton(title: "立即扫码",target: self,action: #selector(showScan(_:)))
            scan.bezelStyle = .rounded
            scan.bezelColor = .systemBlue
            scan.frame = NSRect(x: 16,y: 15,width: 140,height: 29)
            content.addSubview(scan)
        }
        content.addSubview(message)
        let close = CardButton(title: "知道了", target: self, action: #selector(dismissHealthAlert(_:)))
        close.frame = NSRect(x: 315, y: 15, width: 97, height: 29)
        content.addSubview(close)
        return window
    }

    @objc private func dismissHealthAlert(_ sender: NSButton) {
        healthPanel?.orderOut(nil)
        healthPanel = nil
    }

    private func refresh() {
        refreshHealthAlert()
        let currentCards = cards()
        pendingAcknowledgements = pendingAcknowledgements.filter { pendingId in
            !currentCards.contains { $0["noticeId"] as? String == pendingId && ($0["acknowledgedAt"] as? String) != nil }
        }
        guard let card = nextVisibleCard(currentCards, excluding: pendingAcknowledgements.union(dismissedIds)),
              let id = card["noticeId"] as? String else {
            panel?.orderOut(nil); panel = nil; currentId = nil; return
        }
        let revision = try? JSONSerialization.data(withJSONObject: card, options: [.sortedKeys])
        if currentId == id, currentRevision == revision, panel?.isVisible == true { return }
        if currentId != id { expandedRecord = false }
        currentId = id
        currentRevision = revision
        panel?.orderOut(nil)
        let created = makePanel(card: card)
        panel = created
        created.orderFrontRegardless()
    }

    func makePanel(card: [String: Any]) -> CardPanel {
        let presentation = receptionCardPresentation(card)
        let width: CGFloat = 420, padding: CGFloat = 24, bodyWidth = width - 2 * padding
        let document = TopDownView(frame: NSRect(x: 0, y: 0, width: bodyWidth, height: 0))
        var cursor: CGFloat = 0
        let ink = NSColor(calibratedWhite: 0.14, alpha: 1)
        let secondary = NSColor(calibratedWhite: 0.43, alpha: 1)
        func text(_ value: String, size: CGFloat = 14, weight: NSFont.Weight = .regular,
                  color: NSColor? = nil, gap: CGFloat = 8) {
            let label = NSTextField(wrappingLabelWithString: value)
            label.font = .systemFont(ofSize: size, weight: weight)
            label.textColor = color ?? ink
            label.maximumNumberOfLines = 0
            let height = ceil(label.sizeThatFits(NSSize(width: bodyWidth, height: CGFloat.greatestFiniteMagnitude)).height)
            label.isSelectable = true
            label.frame = NSRect(x: 0, y: cursor, width: bodyWidth, height: max(18, height))
            document.addSubview(label)
            cursor += max(18, height) + gap
        }
        func identity(_ label: String, _ value: String, size: CGFloat) -> NSTextField {
            let field = NSTextField(wrappingLabelWithString: "")
            let line = NSMutableAttributedString(string: label + "  ", attributes: [
                .font: NSFont.systemFont(ofSize: 12, weight: .medium), .foregroundColor: secondary
            ])
            line.append(NSAttributedString(string: value, attributes: [
                .font: NSFont.systemFont(ofSize: size, weight: .semibold), .foregroundColor: ink
            ]))
            field.attributedStringValue = line
            field.maximumNumberOfLines = 0
            field.lineBreakMode = .byCharWrapping
            return field
        }
        let statusWidth: CGFloat = min(178, max(72, CGFloat(presentation.contact.count) * 12 + 16))
        let name = identity("客户", presentation.customer, size: 14)
        let nameHeight = max(20, ceil(name.sizeThatFits(NSSize(width: bodyWidth - statusWidth - 12, height: 10000)).height))
        name.frame = NSRect(x: 0, y: cursor, width: bodyWidth - statusWidth - 12, height: nameHeight)
        document.addSubview(name)
        let status = NSTextField(wrappingLabelWithString: presentation.contact)
        status.font = .systemFont(ofSize: 12, weight: .medium)
        status.textColor = NSColor(calibratedRed: 0.05, green: 0.43, blue: 0.33, alpha: 1)
        let statusHeight = max(20, ceil(status.sizeThatFits(NSSize(width: statusWidth, height: 10000)).height))
        status.frame = NSRect(x: bodyWidth - statusWidth, y: cursor, width: statusWidth, height: statusHeight)
        status.alignment = .right
        document.addSubview(status)
        cursor += max(nameHeight, statusHeight) + 5
        text(presentation.openedAt.replacingOccurrences(of: "（北京时间）", with: " · 北京时间"), size: 12, color: secondary, gap: 8)
        if expandedRecord, let uid = card["conversationId"] as? String, Self.chatURL(uid) != nil {
            text("客户 ID  " + uid, size: 12, color: secondary)
        }
        if let status = presentation.latestReplyStatus {
            text("最后一句 · " + status, size: 13, weight: .semibold, gap: 14)
        } else {
            cursor += 12
        }
        for line in (expandedRecord ? presentation.lines[...] : presentation.lines.suffix(4)) {
            if line.isReceipt {
                text(line.caption + "  " + line.text, size: 12, color: secondary, gap: 18)
            } else {
                text(line.caption, size: 12, weight: .medium, color: secondary, gap: 4)
                text(line.text, gap: 18)
            }
        }
        cursor += 2
        text("已完成：" + presentation.completed, size: 13, gap: 6)
        text("下一步：" + presentation.next, size: 13, weight: .medium, gap: 0)
        let documentHeight = ceil(cursor)
        document.frame.size.height = documentHeight
        let screen = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let closeFrame = NSRect(x: width - 96, y: 18, width: 76, height: 32)
        let title = identity("小红书账号", presentation.accountName, size: 15)
        let titleWidth = closeFrame.minX - padding - 12
        let titleHeight = max(22, ceil(title.sizeThatFits(NSSize(width: titleWidth, height: 10000)).height))
        title.frame = NSRect(x: padding, y: 23, width: titleWidth, height: titleHeight)
        let headerHeight = max(64, title.frame.maxY + 16)
        let bodyHeight = min(documentHeight, max(80, screen.height - headerHeight - 72 - 72))
        let size = NSSize(width: width, height: headerHeight + bodyHeight + 72)
        let panel = CardPanel(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.appearance = NSAppearance(named: .aqua)
        panel.level = .floating
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.becomesKeyOnlyIfNeeded = true
        panel.setFrameOrigin(NSPoint(x: screen.maxX - size.width - 24, y: screen.maxY - size.height - 24))
        let content = TopDownView(frame: NSRect(origin: .zero, size: size))
        content.wantsLayer = true
        content.layer?.backgroundColor = NSColor.white.cgColor
        content.layer?.cornerRadius = 16
        content.layer?.masksToBounds = true
        panel.contentView = content
        content.addSubview(title)
        func button(_ title: String, action: Selector, frame: NSRect) -> CardButton {
            let control = CardButton(title: title, target: self, action: action)
            control.isBordered = false
            control.font = .systemFont(ofSize: 13, weight: .medium)
            control.attributedTitle = NSAttributedString(string: title, attributes: [.font: control.font!, .foregroundColor: ink])
            control.frame = frame
            control.focusRingType = .none
            content.addSubview(control)
            return control
        }
        let close = button("关闭 ×", action: #selector(dismissCard(_:)), frame: closeFrame)
        close.identifier = NSUserInterfaceItemIdentifier("close-card")
        close.toolTip = "关闭当前提醒，本批旧提醒不会再弹出"
        let scroll = NSScrollView(frame: NSRect(x: padding, y: headerHeight, width: bodyWidth, height: bodyHeight))
        scroll.hasVerticalScroller = documentHeight > bodyHeight
        scroll.autohidesScrollers = true
        scroll.scrollerStyle = .overlay
        scroll.drawsBackground = false
        scroll.documentView = document
        content.addSubview(scroll)
        scroll.contentView.scroll(to: .zero)
        let footerY = size.height - 52
        let history = button(expandedRecord ? "收起记录" : "查看完整对话", action: #selector(showFullRecord(_:)), frame: NSRect(x: padding - 6, y: footerY, width: 116, height: 32))
        history.identifier = NSUserInterfaceItemIdentifier("full-record")
        if let uid = card["conversationId"] as? String, uid.range(of: "^[0-9a-f]{24}$", options: .regularExpression) != nil {
            let chat = button("打开私信通", action: #selector(openCustomerChat(_:)), frame: NSRect(x: padding + 115, y: footerY, width: 108, height: 32))
            chat.identifier = NSUserInterfaceItemIdentifier(uid)
            chat.toolTip = "请确认网页已登录「" + presentation.accountName + "」，核对客户后再回复"
        }
        let ack = button("知道了", action: #selector(acknowledge(_:)), frame: NSRect(x: width - padding - 96, y: footerY, width: 96, height: 32))
        ack.identifier = NSUserInterfaceItemIdentifier(card["noticeId"] as? String ?? "")
        ack.wantsLayer = true
        ack.layer?.backgroundColor = NSColor(calibratedWhite: 0.94, alpha: 1).cgColor
        ack.layer?.cornerRadius = 7
        return panel
    }

    static func chatURL(_ uid: String) -> URL? {
        guard uid.utf8.count == 24, uid.allSatisfy({ $0.isASCII && $0.isHexDigit }) else { return nil }
        return URL(string: "https://sxt.xiaohongshu.com/im/multiCustomerService?cUserId=" + uid)
    }

    @objc private func openCustomerChat(_ sender: NSButton) {
        guard let uid = sender.identifier?.rawValue, let url = Self.chatURL(uid) else { return }
        NSWorkspace.shared.open(url)
    }

    @objc private func showFullRecord(_ sender: NSButton) {
        guard let id = currentId, let card = cards().first(where: { $0["noticeId"] as? String == id }) else { return }
        expandedRecord.toggle()
        let wasVisible = panel?.isVisible == true
        panel?.orderOut(nil)
        let created = makePanel(card: card)
        panel = created
        if wasVisible { created.orderFrontRegardless() }
    }

    @objc private func dismissCard(_ sender: Any?) {
        var updated = dismissedIds
        for card in cards() { if let id = card["noticeId"] as? String { updated.insert(id) } }
        do {
            try saveDismissedNotices(updated, to: runtime.appendingPathComponent("reception-v2-dismissed-notices.json"))
            dismissedIds = updated
        } catch { return }
        panel?.orderOut(nil); panel = nil; currentId = nil
    }

    @objc private func acknowledge(_ sender: NSButton) {
        let id = sender.identifier?.rawValue ?? ""
        guard requestAcknowledgement(id) else { return }
        panel?.orderOut(nil); panel = nil; currentId = nil
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { self.refresh() }
    }
}

#if !RECEPTION_NOTIFIER_TESTS
@main
struct ReceptionNotifierMain {
    @MainActor static func main() {
        let app = NSApplication.shared
        let delegate = AppDelegate()
        app.delegate = delegate
        app.run()
    }
}

#endif
