using System;
using System.IO;
using System.IO.Compression;
using System.Diagnostics;
using System.Reflection;
using System.Security.Cryptography;
using System.Windows.Forms;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;

[assembly: AssemblyTitle("小红书私信助手安装")]
[assembly: AssemblyProduct("小红书私信助手")]
[assembly: AssemblyVersion("2.0.0.0")]

public static class Installer {
    const string Product = "小红书私信助手";
    static readonly string[] Files = {
        "Book.exe", "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll",
        "WebView2Loader.dll", "LICENSE.txt", "NOTICE.txt"
    };

    // IShellLinkW preserves Chinese names on machines with a non-Chinese system locale.
    [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
    class ShellLink {}
    [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("000214F9-0000-0000-C000-000000000046")]
    interface ILink {
        void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int size, IntPtr data, uint flags);
        void GetIDList(out IntPtr id);
        void SetIDList(IntPtr id);
        void GetDescription(IntPtr name, int size);
        void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string name);
        void GetWorkingDirectory(IntPtr dir, int size);
        void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string dir);
        void GetArguments(IntPtr args, int size);
        void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string args);
        void GetHotkey(out ushort key);
        void SetHotkey(ushort key);
        void GetShowCmd(out int command);
        void SetShowCmd(int command);
        void GetIconLocation(IntPtr icon, int size, out int index);
        void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string icon, int index);
        void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string path, uint reserved);
        void Resolve(IntPtr handle, uint flags);
        void SetPath([MarshalAs(UnmanagedType.LPWStr)] string path);
    }

    public static string Target(string shortcut) {
        var item = (ILink)new ShellLink();
        try {
            ((IPersistFile)item).Load(shortcut, 0);
            var path = new StringBuilder(32768);
            item.GetPath(path, path.Capacity, IntPtr.Zero, 4);
            return Path.GetFullPath(path.ToString());
        } finally { Marshal.ReleaseComObject(item); }
    }

    static void CreateLink(string shortcut, string exe) {
        var item = (ILink)new ShellLink();
        try {
            item.SetPath(exe);
            item.SetWorkingDirectory(Path.GetDirectoryName(exe));
            item.SetDescription("扫码登录，按排班自动接待");
            item.SetIconLocation(exe, 0);
            ((IPersistFile)item).Save(shortcut, true);
        } finally { Marshal.ReleaseComObject(item); }
    }

    static byte[] Embedded(string name) {
        using (var file = typeof(Installer).Assembly.GetManifestResourceStream(name))
        using (var copy = new MemoryStream()) {
            file.CopyTo(copy);
            return copy.ToArray();
        }
    }

    static string Hash(byte[] data) {
        using (var sha = SHA256.Create())
            return BitConverter.ToString(sha.ComputeHash(data)).Replace("-", "");
    }

    static string Digest(string path) {
        using(var stream=File.OpenRead(path))
        using(var sha=SHA256.Create())return BitConverter.ToString(sha.ComputeHash(stream)).Replace("-","");
    }
    static string SafePath(string root,string name){
        if(name.Contains(":")||name.Contains("\\")||name.Contains("..")||name.StartsWith("/"))throw new IOException();
        string path=Path.GetFullPath(Path.Combine(root,name.Replace('/',Path.DirectorySeparatorChar)));
        if(!path.StartsWith(root+Path.DirectorySeparatorChar,StringComparison.OrdinalIgnoreCase))throw new IOException();
        return path;
    }
    static void Unpack(string stage){
        using(var stream=typeof(Installer).Assembly.GetManifestResourceStream("Engine.zip"))
        using(var archive=new ZipArchive(stream,ZipArchiveMode.Read)){
            foreach(var entry in archive.Entries){
                var dest=SafePath(stage,entry.FullName);
                Directory.CreateDirectory(Path.GetDirectoryName(dest));
                using(var input=entry.Open())
                using(var output=new FileStream(dest,FileMode.CreateNew,FileAccess.Write,FileShare.None))input.CopyTo(output);
            }
        }
    }

    static bool Intact(string target) {
        if ((File.GetAttributes(target) & FileAttributes.ReparsePoint) != 0) return false;
        foreach (string name in Files) {
            string file = Path.Combine(target, name);
            if (!File.Exists(file) || (File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0 ||
                Hash(File.ReadAllBytes(file)) != Hash(Embedded(name))) return false;
        }
        string[] manifest=Encoding.UTF8.GetString(Embedded("Engine.sha")).Split(new[]{'\n'},StringSplitOptions.RemoveEmptyEntries);
        foreach(string line in manifest){
            var file=SafePath(target,line.Substring(65));
            if(!File.Exists(file))return false;
            for(string check=file;check!=target;check=Path.GetDirectoryName(check))
                if((File.GetAttributes(check)&FileAttributes.ReparsePoint)!=0)return false;
            if(Digest(file)!=line.Substring(0,64))return false;
        }
        return manifest.Length>0;
    }

    // Install an immutable copy per version. The book lives outside the version folder.
    public static string Install(string root, string desktop) {
        if (String.IsNullOrEmpty(desktop) || !Directory.Exists(desktop))
            throw new DirectoryNotFoundException();
        root = Path.GetFullPath(root);
        string version = Digest(typeof(Installer).Assembly.Location).Substring(0, 16);
        string target = Path.Combine(root, "app-" + version);
        Directory.CreateDirectory(root);
        if ((File.GetAttributes(root) & FileAttributes.ReparsePoint) != 0)
            throw new IOException();
        for (int i = 1; Directory.Exists(target) && !Intact(target); ++i)
            target = Path.Combine(root, "app-" + version + "-" + i);
        if (!Directory.Exists(target)) {
            string stage = Path.Combine(root, "setup-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(stage);
            try {
                foreach (string name in Files) File.WriteAllBytes(Path.Combine(stage, name), Embedded(name));
                Unpack(stage);
                Directory.Move(stage, target);
            } finally {
                if (Directory.Exists(stage)) Directory.Delete(stage, true);
            }
        }
        if (!Intact(target)) throw new InvalidDataException();
        string exe = Path.Combine(target, "Book.exe");
        using (var probe = Process.Start(new ProcessStartInfo(exe, "--check-runtime") {
            UseShellExecute = false, WorkingDirectory = target
        })) {
            if (!probe.WaitForExit(15000) || probe.ExitCode != 0)
                throw new InvalidOperationException("请让公司 IT 检查 Microsoft Edge WebView2，再双击安装。原快捷方式没有改动。");
        }
        string link = Path.Combine(desktop, Product + ".lnk");
        if (File.Exists(link)) {
            string old = Target(link);
            if (!old.StartsWith(root + Path.DirectorySeparatorChar + "app-", StringComparison.OrdinalIgnoreCase)
                || !String.Equals(Path.GetFileName(old), "Book.exe", StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("桌面上已有同名图标。请先给旧图标改个名字，再双击安装包。");
        }
        // Always create a fresh link so no arguments from a previous shortcut survive.
        string temp = Path.Combine(desktop, Guid.NewGuid().ToString("N") + ".lnk");
        try {
            CreateLink(temp, exe);
            if (!String.Equals(Target(temp), exe, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException();
            if (File.Exists(link)) File.Replace(temp, link, null);
            else File.Move(temp, link);
        } finally { if (File.Exists(temp)) File.Delete(temp); }
        return exe;
    }

    [STAThread]
    static int Main() {
        try {
            string dir = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (String.IsNullOrEmpty(dir)) throw new DirectoryNotFoundException();
            string exe = Install(Path.Combine(dir, "YqnReceptionBook"),
                                 Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory));
            Process.Start(new ProcessStartInfo(exe) {
                UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(exe)
            });
            return 0;
        } catch (Exception e) {
            string reason = e is InvalidOperationException ? e.Message :
                "安装没完成。请保留原文件，把这个提示发给交接同事。";
            MessageBox.Show(reason, Product, MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return 1;
        }
    }
}
