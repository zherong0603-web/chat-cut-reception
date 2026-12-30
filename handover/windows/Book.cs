using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: AssemblyTitle("小红书私信助手")]
[assembly: AssemblyProduct("小红书私信助手")]
[assembly: AssemblyVersion("2.0.0.0")]

public sealed class Draft {
    const string Empty = "{\"version\":1,\"shifts\":[],\"entries\":[]}";
    const string Marker = "<script type=\"application/json\" id=\"settings\">";
    const string Archive = "<script type=\"application/octet-stream\" id=\"source\">";
    readonly string file;
    readonly string page;
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
    public Draft(string directory) {
        Directory.CreateDirectory(directory);
        file = Path.Combine(directory, "book.json");
        using (var stream = typeof(Draft).Assembly.GetManifestResourceStream("book.html"))
        using (var reader = new StreamReader(stream, Utf8)) page = reader.ReadToEnd();
        if (!page.Contains(Marker + Empty + "</script>")) throw new InvalidDataException();
    }
    static void Check(string value) {
        // The page validates all business fields. Never put markup in the JSON data block.
        if (value.Length > 500000 || !value.StartsWith("{\"version\":1,", StringComparison.Ordinal)
            || !value.EndsWith("}", StringComparison.Ordinal) || value.IndexOf('<') >= 0
            || value.IndexOf('>') >= 0 || value.IndexOf('\0') >= 0) throw new InvalidDataException();
    }
    bool recovering;
    public string Page { get { return page; } }
    public string Read(bool previous) {
        recovering = previous;
        string path = previous ? file + ".previous" : file;
        if (!previous && !File.Exists(file) && !File.Exists(file + ".previous")) return Empty;
        if (new FileInfo(path).Length > 2000000) throw new InvalidDataException();
        var value = File.ReadAllText(path, Utf8);
        Check(value);
        return value;
    }
    public string Export(string expected) {
        Check(expected);
        if (expected != Read(false)) throw new IOException();
        return page.Replace(Marker + Empty, Marker + expected);
    }
    public byte[] Source() {
        int start = page.IndexOf(Archive, StringComparison.Ordinal) + Archive.Length;
        return Convert.FromBase64String(page.Substring(start, page.IndexOf('<', start) - start));
    }
    public void Save(string value) {
        Check(value);
        var tmp = file + "." + Guid.NewGuid().ToString("N");
        try {
            byte[] bytes = Utf8.GetBytes(value);
            using (var output = new FileStream(tmp, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                output.Write(bytes, 0, bytes.Length);
                output.Flush(true);
            }
            string backup = file + ".previous";
            if (File.Exists(file)) File.Replace(tmp, file, recovering ? file + ".damaged-" + Guid.NewGuid().ToString("N") : backup);
            else File.Move(tmp, file);
            if (File.ReadAllText(file, Utf8) != value) throw new IOException();
            if (!File.Exists(backup)) File.Copy(file, backup);
            recovering = false;
        } finally { if (File.Exists(tmp)) File.Delete(tmp); }
    }
}

public sealed class BookWindow : Form {
    const string Url = "https://reception.invalid/";
    readonly WebView2 view = new WebView2 { Dock = DockStyle.Fill, AllowExternalDrop = false };
    readonly string directory;
    readonly Draft draft;
    bool closing, asking;
    readonly Host host;
    FileStream guard;
    public CoreWebView2 Web { get { return view.CoreWebView2; } }

    public BookWindow(string home,string appRoot=null) {
        directory = home;
        draft = new Draft(home);
        Text = "小红书私信助手";
        Icon = Icon.ExtractAssociatedIcon(typeof(BookWindow).Assembly.Location);
        StartPosition = FormStartPosition.CenterScreen;
        ClientSize = new Size(980, 740);
        MinimumSize = new Size(540, 525);
        AutoScaleMode = AutoScaleMode.Dpi;
        AutoScaleDimensions = new SizeF(96f, 96f);
        BackColor = Color.White;
        Controls.Add(view);
        host = new Host(this,home,appRoot??AppDomain.CurrentDomain.BaseDirectory,
            text=>{if(Web!=null&&Web.Source==Url)Web.PostWebMessageAsString("desk:"+text);});
        guard=new FileStream(Path.Combine(home,"reception.lock"),FileMode.OpenOrCreate,FileAccess.ReadWrite,FileShare.None);
        FormClosing += CheckClose;
    }

    protected override void Dispose(bool disposing) {
        if(disposing){host?.Dispose();guard?.Dispose();}
        base.Dispose(disposing);
    }

    public async Task OpenBook() {
        CoreWebView2Environment.SetLoaderDllFolderPath(Path.GetDirectoryName(typeof(BookWindow).Assembly.Location));
        var env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(directory, "View"));
        await view.EnsureCoreWebView2Async(env);
        var web = Web;
        web.Settings.AreDevToolsEnabled = false;
        web.Settings.AreDefaultContextMenusEnabled = false;
        web.Settings.AreBrowserAcceleratorKeysEnabled = false;
        web.Settings.AreHostObjectsAllowed = false;
        web.Settings.IsStatusBarEnabled = false;
        web.Settings.IsPasswordAutosaveEnabled = false;
        web.Settings.IsGeneralAutofillEnabled = false;
        web.NewWindowRequested += (s, e) => e.Handled = true;
        web.PermissionRequested += (s, e) => e.State = CoreWebView2PermissionState.Deny;
        web.DownloadStarting += (s, e) => e.Cancel = true;
        web.NavigationStarting += (s, e) => e.Cancel = e.Uri != Url;
        // HTTPS here is a fixed in-memory document origin. Never fall back to the network.
        web.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
        web.WebResourceRequested += (s, e) => {
            e.Response = env.CreateWebResourceResponse(null, 403, "Denied", "");
            if (e.Request.Uri != Url || e.Request.Method != "GET" ||
                e.ResourceContext != CoreWebView2WebResourceContext.Document) return;
            byte[] bytes = Encoding.UTF8.GetBytes(draft.Page);
            e.Response = env.CreateWebResourceResponse(new MemoryStream(bytes), 200, "OK",
                "Content-Type: text/html; charset=utf-8\r\nCache-Control: no-store");
        };
        web.WebMessageReceived += HandleMessage;
        web.Navigate(Url);
    }

    void HandleMessage(object sender, CoreWebView2WebMessageReceivedEventArgs e) {
        if (e.Source != Url || Web.Source != Url) return;
        string request;
        try { request = e.TryGetWebMessageAsString(); } catch { return; }
        if (request == "permit") {
            BeginInvoke(new Action(host.Import));
            return;
        }
        if (request.StartsWith("desk:",StringComparison.Ordinal)) {
            string line=request.Substring(5);
            if(line.Length<=500000&&line.IndexOfAny(new[]{'\n','\r'})<0&&
               System.Text.RegularExpressions.Regex.IsMatch(line,"^\\{\"op\":\"(add|list|apply|resume|pause|scan|cancel)\"[,}]"))
                host.Command(line);
            return;
        }
        if (request == "open" || request == "previous") {
            try { Web.PostWebMessageAsString(request + ":" + draft.Read(request == "previous")); }
            catch { Web.PostWebMessageAsString(request + ":null"); }
            if(request=="open")host.Start();
            return;
        }
        if (request.StartsWith("export:book:", StringComparison.Ordinal) || request == "export:source") {
            BeginInvoke(new Action(() => Export(request == "export:source" ? null : request.Substring(12))));
            return;
        }
        var fields = request.Split(new[] {':'}, 3);
        int serial;
        if (fields.Length != 3 || fields[0] != "save" || !Int32.TryParse(fields[1], out serial) || serial < 1) return;
        try { draft.Save(fields[2]); }
        catch { Web.PostWebMessageAsString("error:" + serial); return; }
        Web.PostWebMessageAsString("saved:" + serial);
    }

    void Export(string expected) {
        bool book = expected != null;
        string ext = book ? "html" : "zip";
        using (var dialog = new SaveFileDialog {
            Title = book ? "保存交接文件" : "导出程序备份",
            FileName = (book ? "小红书接待交接-" : "小红书接待程序-") + DateTime.UtcNow.AddHours(8).ToString("yyyyMMdd-HHmmss") + "." + ext,
            Filter = (book ? "接待本" : "程序备份") + "|*." + ext, DefaultExt = ext }) {
            if (dialog.ShowDialog(this) != DialogResult.OK) return;
            try {
                if (!String.Equals(Path.GetExtension(dialog.FileName), "." + ext, StringComparison.OrdinalIgnoreCase))
                    throw new IOException();
                byte[] data = book ? Encoding.UTF8.GetBytes(draft.Export(expected)) : draft.Source();
                using (var output = new FileStream(dialog.FileName, FileMode.CreateNew, FileAccess.Write)) {
                    output.Write(data, 0, data.Length);
                    output.Flush(true);
                }
                if (!System.Linq.Enumerable.SequenceEqual(data, File.ReadAllBytes(dialog.FileName))) throw new IOException();
                Web.PostWebMessageAsString(book ? "exported:book" : "exported:source");
            } catch { MessageBox.Show(this, "未完成导出。请先确认草稿已保存，再换个新文件名。", Text); }
        }
    }

    async void CheckClose(object sender, FormClosingEventArgs e) {
        if (closing || Web == null || e.CloseReason != CloseReason.UserClosing) return;
        e.Cancel = true;
        if(host.Active&&!host.Quitting){Hide();return;}
        if (asking) return;
        asking = true;
        bool saved = false;
        try { saved = await Web.ExecuteScriptAsync("window.bookHasPendingEdits?.()") == "false"; } catch {}
        if (saved || MessageBox.Show(this, "还有内容没保存。要放弃这些改动吗？", Text,
            MessageBoxButtons.YesNo, MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) == DialogResult.Yes) {
            closing = true;
            BeginInvoke(new Action(Close));
        }
        if(!closing)host.KeepOpen();
        asking = false;
    }

    [STAThread]
    static int Main(string[] args) {
        if (args.Length == 1 && args[0] == "--check-runtime") {
            try {
                CoreWebView2Environment.SetLoaderDllFolderPath(AppDomain.CurrentDomain.BaseDirectory);
                return String.IsNullOrEmpty(CoreWebView2Environment.GetAvailableBrowserVersionString()) ? 1 : 0;
            } catch { return 1; }
        }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        bool first;
        using(var open = new EventWaitHandle(false,EventResetMode.AutoReset,@"Local\YqnReception_Open"))
        using (var guard = new Mutex(true, @"Local\YqnReceptionBook_v1", out first)) {
            if (!first) {
                open.Set();
                return 0;
            }
            try {
                string home = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "YqnReceptionBook");
                using (var window = new BookWindow(home)) {
                    var listener=ThreadPool.RegisterWaitForSingleObject(open,(s,b)=>{
                        try{window.BeginInvoke(new Action(window.host.Restore));}catch(InvalidOperationException){}
                    },null,Timeout.Infinite,false);
                    window.Shown += async (s, e) => {
                        if(Array.IndexOf(args,"--background")>=0)window.Hide();
                        try { await window.OpenBook(); }
                        catch (Exception ex) {
                            MessageBox.Show(window, ex is WebView2RuntimeNotFoundException ?
                                "请让公司 IT 安装 Microsoft Edge WebView2，再打开私信助手。" :
                                "接待本没能打开。请保留原文件，联系交接同事。", window.Text);
                            window.closing = true;
                            window.Close();
                        }
                    };
                    Application.Run(window);
                    listener.Unregister(null);
                }
            } catch {
                MessageBox.Show("请保留原文件，联系交接同事。", "私信助手没能打开");
                return 1;
            }
            GC.KeepAlive(guard);
            return 0;
        }
    }
}
