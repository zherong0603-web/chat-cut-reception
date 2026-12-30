// Runs only on a disposable Windows worker. No desktop, credentials or real accounts.
using System;
using System.IO;
using System.Threading.Tasks;
using System.Windows.Forms;

static class Smoke {
    static void Require(bool ok, string label) {
        if (!ok) throw new Exception(label);
    }

    static async Task Until(BookWindow app, string condition, string label) {
        for (int i = 0; i < 150; ++i) {
            if (await app.Web.ExecuteScriptAsync("Boolean(" + condition + ")") == "true") return;
            await Task.Delay(100);
        }
        throw new Exception(label + " " + await app.Web.ExecuteScriptAsync(
            "JSON.stringify([location.origin,document.body?.dataset.state,document.getElementById('mode')?.innerText,document.getElementById('issue')?.innerText])"));
    }

    static async Task Rehearse(BookWindow app, string root) {
        await app.OpenBook();
        const string ready = "document.body?.dataset.state==='ok' && document.querySelector('.workspace')?.hidden===false";
        await Until(app,ready,"offline UI startup");
        await Until(app,"document.getElementById('device')?.innerText.length===12 && document.querySelectorAll('.station').length===3 && document.querySelectorAll('.scanButton').length===0 && !document.getElementById('importPermit').hidden && !document.getElementById('desk').hidden","waiting for a signed handover");
        Console.WriteLine("Signed handover gate shown. No account can scan or start.");
        await app.Web.ExecuteScriptAsync("document.querySelector('button[data-page=time]').click()");
        await Until(app, "document.querySelector('nav')?.getBoundingClientRect().width>0 && document.getElementById('addShift')?.getBoundingClientRect().bottom<=window.innerHeight && document.documentElement.scrollWidth<=window.innerWidth", "schedule visible without scrolling");
        Console.WriteLine("First screen fits the Windows app window.");
        await app.Web.ExecuteScriptAsync("document.getElementById('weekly').click();document.getElementById('allDay').click();document.getElementById('addShift').click();");
        await Until(app, "document.getElementById('notice')?.textContent.includes('已存到')","save shift");
        var check = new Draft(root);
        string saved = check.Read(false);
        Require(saved.Contains("\"end\":\"18:00\"") && check.Export(saved).Contains(saved), "read/export shift");
        Require(check.Source()[0] == 80, "source archive");
        await app.Web.ExecuteScriptAsync("document.querySelector('button[data-page=need]').click();document.getElementById('question').value='整理常见问题';document.getElementById('addEntry').click();");
        await Until(app, "document.getElementById('notice')?.textContent.includes('已存到') && document.getElementById('entries')?.textContent.includes('整理常见问题')","save need");
        string latest = check.Read(false);
        Require(latest.Contains("整理常见问题"), "need persisted");
        app.Web.Reload();
        await Until(app, ready + " && document.getElementById('shifts')?.textContent.includes('18:00') && document.querySelector('nav [aria-current]')?.dataset.page==='desk'", "reopen");
        await app.Web.ExecuteScriptAsync("document.querySelector('button[data-page=need]').click()");
        await Until(app,"document.getElementById('entries')?.textContent.includes('整理常见问题')","reopened need");
        File.Delete(Path.Combine(root, "book.json"));
        bool refused = false;
        try { check.Export(latest); } catch (IOException) { refused = true; }
        Require(refused, "missing file did not block stale export");
        app.Web.Reload();
        await Until(app, ready + " && document.getElementById('issue')?.textContent.includes('已找回') && document.getElementById('notice')?.textContent.includes('已存到')", "recover");
        Require(check.Read(false) == saved, "recovered shift");
        Console.WriteLine("Native offline window: save, reopen, export consistency and recovery passed.");
    }

    [STAThread]
    public static int Main() {
        try {
            Application.EnableVisualStyles();
            var dir = Path.Combine(AppDomain.CurrentDomain.BaseDirectory,"隔离 安装");
            var desk = Path.Combine(dir,"图标");
            var root = Path.Combine(dir,"接待本");
            Directory.CreateDirectory(desk);
            string first = Installer.Install(root, desk);
            Require(File.Exists(first), "install");
            var book = new Draft(root);
            var empty = book.Read(false);
            book.Save(empty);
            Require(first == Installer.Install(root, desk), "idempotent install");
            Require(File.Exists(Path.Combine(root, "book.json")), "draft preserved");
            File.Delete(Path.Combine(Path.GetDirectoryName(first),"WebView2Loader.dll"));
            string repaired = Installer.Install(root, desk);
            Require(first != repaired && File.Exists(repaired), "repair");
            var shortcuts = Directory.GetFiles(desk, "*.lnk");
            Require(shortcuts.Length == 1, "single shortcut");
            string actual = Installer.Target(shortcuts[0]);
            Require(String.Equals(actual, repaired, StringComparison.OrdinalIgnoreCase), "shortcut points to repaired app");
            Console.WriteLine("Installation, shortcut, reinstall, repair and preserved draft passed.");
            using (var app = new BookWindow(root,Path.GetDirectoryName(repaired)) { Opacity = 0, ShowInTaskbar = false }) {
                int result = 1;
                app.Shown += async (s,e) => {
                    try { await Rehearse(app,root); result = 0; }
                    catch (Exception ex) { Console.Error.WriteLine(ex); }
                    finally { Application.ExitThread(); }
                };
                Application.Run(app);
                return result;
            }
        } catch (Exception ex) { Console.Error.WriteLine(ex); return 1; }
    }
}
