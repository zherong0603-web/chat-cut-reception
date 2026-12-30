using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;
using System.Security.Principal;
using Microsoft.Win32;

// The process tree belongs to this window. A crash cannot leave a sender
// behind when the operator reopens the app or an automatic restart begins.
public sealed class Host : IDisposable {
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr a,string name);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job,int type,IntPtr data,uint size);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job,IntPtr process);
    [DllImport("kernel32.dll",SetLastError=true)] static extern bool CloseHandle(IntPtr h);
    readonly string root,home;
    readonly Form form;
    readonly Action<string> post;
    readonly NotifyIcon tray;
    Process child;
    IntPtr job;
    bool closed;
    public bool Active {get;private set;}
    public bool Quitting {get;private set;}
    public void KeepOpen(){Quitting=false;}
    const string Label="YqnReceptionBook";
    const string Run=@"Software\Microsoft\Windows\CurrentVersion\Run";
    const string Unavailable="{\"type\":\"error\",\"code\":\"unavailable\"}";
    readonly Timer restart=new Timer {Interval=5000};
    public Host(Form window,string directory,string appRoot,Action<string> send){
        home=directory;
        root=appRoot;
        form=window;post=send;
        tray=new NotifyIcon {Icon=window.Icon,Text="小红书私信助手",ContextMenuStrip=new ContextMenuStrip()};
        tray.DoubleClick+=(s,e)=>Restore();
        tray.BalloonTipClicked+=(s,e)=>{Restore();post("{\"type\":\"focus\"}");};
        tray.ContextMenuStrip.Items.Add("打开私信助手",null,(s,e)=>Restore());
        tray.ContextMenuStrip.Items.Add("退出并停止本机接待",null,(s,e)=>{Quitting=true;window.Close();});
        restart.Tick+=(s,e)=>{restart.Stop();Start();};
    }
    public void Restore(){
        form.Show();form.WindowState=FormWindowState.Normal; form.Activate();
        tray.Visible=Active;
    }
    void AutoLaunch(bool on) {
        // Smoke tests use a disposable root and never register startup.
        if(home!=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),Label))return;
        try{
            using(var key=Registry.CurrentUser.CreateSubKey(Run)){
                if(on)key.SetValue(Label,"\""+Path.Combine(root,"Book.exe")+"\" --background");
                else key.DeleteValue(Label,false);
            }
        }catch{post("{\"type\":\"error\",\"code\":\"startup\"}");}
    }
    bool registered;
    int failures;
    void Receive(string text){
        if(text==Unavailable){Console.Error.WriteLine("startup rejected");Lost();return;}
        if(text.StartsWith("{\"type\":\"status\",",StringComparison.Ordinal)){
            failures=0;
            bool active=text.Contains("\"on\":true");
            if(!registered||active!=Active){
                registered=true;Active=active;tray.Visible=active;
                if(!text.Contains("\"locked\":true"))AutoLaunch(active);
                if(!active&&!form.Visible)Restore();
            }
        }
        if(text.StartsWith("{\"type\":\"auth\",",StringComparison.Ordinal)){
            tray.Visible=true;
            var value=new System.Web.Script.Serialization.JavaScriptSerializer().Deserialize<System.Collections.Generic.Dictionary<string,string>>(text);
            tray.ShowBalloonTip(15000,"小红书需要扫码",value["name"]+" 已暂停。点这里扫码登录。",ToolTipIcon.Warning);
        }
        post(text);
    }
    void CheckJob(bool ok,string stage){
        if(ok)return;
        int code=Marshal.GetLastWin32Error();
        Console.Error.WriteLine(stage+" failed: "+code);
        throw new IOException();
    }
    public void Start(){
        if(closed)return;
        if(child!=null){Command("{\"op\":\"list\"}");return;}
        try {
            var tree=CreateJobObject(IntPtr.Zero,null);
            CheckJob(tree!=IntPtr.Zero,"create job");
            job=tree;
            var info=Marshal.AllocHGlobal(144);
            try{
                Marshal.Copy(new byte[144],0,info,144);
                // JOBOBJECT_EXTENDED_LIMIT_INFORMATION on win-x64
                Marshal.WriteInt32(info,16,0x2000);
                CheckJob(SetInformationJobObject(tree,9,info,144),"set job");
            }finally{Marshal.FreeHGlobal(info);}
            var engine=Path.Combine(root,"Engine");
            var file=Path.Combine(engine,"node.exe");
            var cfg=new ProcessStartInfo(file,"handover/service/main.mjs \""+home+"\""){
                UseShellExecute=false,CreateNoWindow=true,WorkingDirectory=engine,
                RedirectStandardInput=true,RedirectStandardOutput=true,RedirectStandardError=true,
                StandardOutputEncoding=new UTF8Encoding(false,true)};
            foreach(string varName in new[]{"NODE_OPTIONS","NODE_PATH","NODE_EXTRA_CA_CERTS","NODE_DEBUG","DEBUG","PWDEBUG"})
                cfg.EnvironmentVariables.Remove(varName);
            var p=Process.Start(cfg);
            child=p;
            CheckJob(AssignProcessToJobObject(tree,p.Handle),"assign job");
            p.OutputDataReceived+=(s,e)=>{
                if(closed||form.IsDisposed)return;
                try{form.BeginInvoke(new Action(()=>{
                    if(child!=p||closed)return;
                    if(e.Data==null){Console.Error.WriteLine("service closed");Lost();return;}
                    Receive(e.Data);
                }));}catch(InvalidOperationException){}
            };
            p.ErrorDataReceived+=(s,e)=>{
                if(e.Data!=null&&System.Text.RegularExpressions.Regex.IsMatch(e.Data,@"^startup [a-zA-Z]+ [A-Za-z_]+$"))
                    Console.Error.WriteLine(e.Data);
            };
            p.BeginErrorReadLine();p.BeginOutputReadLine();
            var id=Registry.GetValue(@"HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Cryptography","MachineGuid",null) as string;
            Guid guid;
            if(!Guid.TryParse(id,out guid))throw new InvalidDataException();
            Command("{\"op\":\"hello\",\"binding\":\""+guid.ToString("N")+"-"+WindowsIdentity.GetCurrent().User.Value+"\"}");
        } catch(Exception ex) {Console.Error.WriteLine("start "+ex.GetType().Name);Lost();}
    }
    public void Command(string value){
        if(closed||child==null){post(Unavailable);return;}
        try{
            byte[] bytes=Encoding.UTF8.GetBytes(value+"\n");
            var input=child.StandardInput.BaseStream;
            input.Write(bytes,0,bytes.Length);input.Flush();
        }catch(Exception ex){Console.Error.WriteLine("send "+ex.GetType().Name);Lost();}
    }
    public void Import(){
        using(var dialog=new OpenFileDialog {Title="选择交接人发来的文件",Filter="交接文件|*.yqn",CheckFileExists=true}){
            if(dialog.ShowDialog(form)!=DialogResult.OK)return;
            try{
                if(new FileInfo(dialog.FileName).Length>12000000)throw new IOException();
                string token=File.ReadAllText(dialog.FileName,Encoding.ASCII).Trim();
                if(!System.Text.RegularExpressions.Regex.IsMatch(token,@"\A[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\z"))throw new IOException();
                Command("{\"op\":\"unlock\",\"token\":\""+token+"\"}");
            }catch{post("{\"type\":\"error\",\"code\":\"invalidFile\"}");}
        }
    }
    void Lost(){
        Release(false);
        if(closed)return;
        if(++failures>=3) {
            post("{\"type\":\"error\",\"code\":\"stopped\"}");
            if(!form.Visible)Restore();
            return;
        }
        post(Unavailable);restart.Start();
    }
    void Release(bool wait){
        var p=child;child=null;
        if(p!=null){
            try{
                p.StandardInput.Close();
                if(!p.HasExited&&(!wait||!p.WaitForExit(6000)))p.Kill();
            }catch{}
            p.Dispose();
        }
        if(job!=IntPtr.Zero){CloseHandle(job);job=IntPtr.Zero;}
    }
    public void Dispose(){
        if(closed)return;
        closed=true;restart.Dispose();tray.Dispose();Release(true);
    }
}
