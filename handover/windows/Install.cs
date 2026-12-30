using System;
using System.IO;
using System.Diagnostics;
using System.Reflection;
using System.Security.Cryptography;
using System.Windows.Forms;

[assembly: AssemblyTitle("小红书私信助手安装")]
[assembly: AssemblyProduct("小红书私信助手")]
[assembly: AssemblyVersion("1.0.0.0")]

public static class Installer {
    const string Product = "小红书私信助手";
    static readonly string[] Files = {
        "Book.exe", "Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll",
        "WebView2Loader.dll", "LICENSE.txt", "NOTICE.txt"
    };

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

    static bool Intact(string target) {
        if ((File.GetAttributes(target) & FileAttributes.ReparsePoint) != 0) return false;
        foreach (string name in Files) {
            string file = Path.Combine(target, name);
            if (!File.Exists(file) || (File.GetAttributes(file) & FileAttributes.ReparsePoint) != 0 ||
                Hash(File.ReadAllBytes(file)) != Hash(Embedded(name))) return false;
        }
        return true;
    }

    // Install an immutable copy per version. The book lives outside the version folder.
    public static string Install(string root, string desktop) {
        if (String.IsNullOrEmpty(desktop) || !Directory.Exists(desktop))
            throw new DirectoryNotFoundException();
        string version = Hash(File.ReadAllBytes(typeof(Installer).Assembly.Location)).Substring(0, 16);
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
        dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell"));
        if (File.Exists(link)) {
            string old = shell.CreateShortcut(link).TargetPath;
            if (!old.StartsWith(root + Path.DirectorySeparatorChar + "app-", StringComparison.OrdinalIgnoreCase)
                || !String.Equals(Path.GetFileName(old), "Book.exe", StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("桌面上已有同名图标。请先给旧图标改个名字，再双击安装包。");
        }
        // Always create a fresh link so no arguments from a previous shortcut survive.
        string temp = Path.Combine(desktop, Guid.NewGuid().ToString("N") + ".lnk");
        try {
            dynamic shortcut = shell.CreateShortcut(temp);
            shortcut.TargetPath = exe;
            shortcut.WorkingDirectory = target;
            shortcut.Description = "排班、补回答和记需求";
            shortcut.IconLocation = exe + ",0";
            shortcut.Save();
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
