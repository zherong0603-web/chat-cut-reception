import AppKit
import Foundation

@main
struct NotifierNativeTest {
    @MainActor static func main() throws {
        NSApplication.shared.setActivationPolicy(.prohibited)
        let args = CommandLine.arguments
        let directory = URL(fileURLWithPath: args[args.firstIndex(of: "--runtime")! + 1], isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let file = directory.appendingPathComponent("reception-v2-notification-queue.json")
        let original: [[String: Any]] = [
            ["noticeId": "native-a", "conversationId": String(repeating: "a", count: 24), "kind": "ready_to_follow", "accountName": "测试品牌（甲）海外仓", "fields": ["客户": "测试客户", "联系方式": "已添加企微", "下一步": "销售联系客户"], "details": ["customerText": "我要美国仓报价"]],
            ["noticeId": "native-b", "kind": "ready_to_follow"]
        ]
        let originalData = try JSONSerialization.data(withJSONObject: original)
        try originalData.write(to: file)
        let delegate = AppDelegate()
        let alert = receptionHealthAlert(["armed": true, "error": "auth_required"], runtimeName: ".runtime-yqn")!
        let healthDelegate = AppDelegate(runtime: directory.appendingPathComponent(".runtime-yqn"))
        let healthPanel = healthDelegate.makeHealthPanel(alert)
        let other = healthDelegate.makeHealthPanel(receptionHealthAlert(["armed":true,"error":"auth_required"],runtimeName:".runtime")!)
        precondition(!other.contentView!.subviews.contains { ($0 as? NSButton)?.title == "立即扫码" })
        precondition(!healthPanel.isVisible && !healthPanel.canBecomeKey && !healthPanel.canBecomeMain)
        precondition(healthPanel.contentView?.subviews.contains { ($0 as? NSButton)?.title == "知道了" } == true)
        let healthLabels = healthPanel.contentView!.subviews.compactMap { $0 as? NSTextField }
        precondition(healthLabels.contains { $0.stringValue == "小红书账号  运去哪（YQN）海外仓" })
        precondition(healthPanel.contentView?.subviews.contains { ($0 as? NSButton)?.title == "立即扫码" } == true)
        precondition(!healthLabels.contains { $0.stringValue.contains(".command") })
        for field in healthLabels {
            precondition(field.frame.height >= field.sizeThatFits(NSSize(width: field.frame.width, height: 10000)).height)
            precondition(healthLabels.allSatisfy { $0 === field || !$0.frame.intersects(field.frame) })
        }
        let card = delegate.makePanel(card: original[0])
        delegate.panel = card
        delegate.currentId = "native-a"
        precondition(!card.isVisible && !card.canBecomeKey && !card.canBecomeMain)
        guard let content = card.contentView else { fatalError("missing content") }
        func control(_ title: String, in panel: NSPanel) -> NSButton {
            guard let button = panel.contentView?.subviews.compactMap({ $0 as? NSButton }).first(where: { $0.title == title }) else { fatalError("missing control: \(title)") }
            precondition(button.isEnabled && button.target != nil && button.action != nil)
            precondition(panel.contentView!.bounds.contains(button.frame), "control is outside the window")
            return button
        }
        let close = control("关闭 ×", in: card)
        let ack = control("知道了", in: card)
        let chat = control("打开私信通", in: card)
        precondition(AppDelegate.chatURL(chat.identifier!.rawValue)?.absoluteString == "https://sxt.xiaohongshu.com/im/multiCustomerService?cUserId=aaaaaaaaaaaaaaaaaaaaaaaa")
        precondition(AppDelegate.chatURL("aaaaaaaaaaaaaaaaaaaaaa&x") == nil)
        let history = control("查看完整对话", in: card)
        precondition(card.frame.height < 420, "short conversation must not leave a fixed tall blank panel")
        let scroll = content.subviews.compactMap({ $0 as? NSScrollView }).first!
        func checkAccountHeader(_ name: String, in panel: NSPanel) {
            let content = panel.contentView!
            let header = content.subviews.compactMap { $0 as? NSTextField }.first { $0.stringValue == "小红书账号  " + name }
            guard let header else { fatalError("missing full account name") }
            let close = control("关闭 ×", in: panel)
            let scroll = content.subviews.compactMap { $0 as? NSScrollView }.first!
            precondition(content.bounds.contains(header.frame) && !header.frame.intersects(close.frame))
            precondition(header.frame.maxY < scroll.frame.minY && close.frame.maxY < scroll.frame.minY)
            precondition(header.frame.height >= header.sizeThatFits(NSSize(width: header.frame.width, height: 10000)).height)
        }
        checkAccountHeader("测试品牌（甲）海外仓", in: card)
        let customer = scroll.documentView!.subviews.compactMap { $0 as? NSTextField }.first { $0.stringValue == "客户  测试客户" }
        precondition(customer != nil, "customer must have a separate labeled row")
        precondition(scroll.frame.maxY < ack.frame.minY, "footer overlaps transcript")
        history.performClick(nil)
        precondition(delegate.expandedRecord, "full record action did not expand")
        precondition(delegate.panel?.isVisible == false, "offscreen test must not display any window")
        _ = control("收起记录", in: delegate.panel!)
        let expanded = delegate.panel!
        control("收起记录", in: expanded).performClick(nil)
        precondition(!delegate.expandedRecord)
        close.performClick(nil)
        precondition(loadDismissedNotices(from: directory.appendingPathComponent("reception-v2-dismissed-notices.json")) == ["native-a", "native-b"])
        let queueAfterClose = try! Data(contentsOf: file)
        precondition(queueAfterClose == originalData, "close must not mutate business queue")
        let request = directory.appendingPathComponent("reception-v2-notification-ack-request.json")
        precondition(!FileManager.default.fileExists(atPath: request.path), "close must not manufacture acknowledgement")
        ack.performClick(nil)
        let saved = try JSONSerialization.jsonObject(with: Data(contentsOf: request)) as! [String: Any]
        precondition(saved["noticeIds"] as? [String] == ["native-a"], "only clicked card may be acknowledged")
        let second = delegate.makePanel(card: original[1])
        checkAccountHeader("未记录", in: second)
        control("知道了", in: second).performClick(nil)
        let merged = try JSONSerialization.jsonObject(with: Data(contentsOf: request)) as! [String: Any]
        precondition(merged["noticeIds"] as? [String] == ["native-a", "native-b"], "a rapid second click must preserve first pending acknowledgement")
        precondition(loadPendingAcknowledgements(from: request) == ["native-a", "native-b"], "restart must retain pending acknowledgements")
        let longText = String(repeating: "这是客户的长消息，需要在正文中滚动查看。", count: 90)
        let longName = String(repeating: "测试账号全名", count: 10)
        let longCard = delegate.makePanel(card: ["accountName": longName, "fields": ["客户": "测试客户"], "details": ["customerText": longText]])
        checkAccountHeader(longName, in: longCard)
        _ = control("关闭 ×", in: longCard)
        _ = control("知道了", in: longCard)
        precondition(longCard.frame.height <= (NSScreen.main?.visibleFrame.height ?? 900) - 48)
        precondition(longCard.contentView!.subviews.compactMap({ $0 as? NSScrollView }).first!.hasVerticalScroller)
        print("Native popup verified offscreen: compact layout, fixed controls, expand/collapse, persisted close, isolated ACK, rapid ACK merge, long transcript scrolling.")
    }
}
