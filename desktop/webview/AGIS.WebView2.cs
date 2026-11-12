using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace AgisDesktop
{
    internal static class Program
    {
        private static int exitCode;

        [STAThread]
        private static int Main(string[] args)
        {
            SetProcessDPIAware();
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            LaunchOptions options;
            try
            {
                options = LaunchOptions.Parse(args);
                options.Validate();
                if (!String.IsNullOrEmpty(options.CheckFile))
                {
                    options.WriteCheck(options.CheckFile);
                    return 0;
                }
            }
            catch (Exception error)
            {
                MessageBox.Show(error.Message, "AGIS 启动失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 2;
            }

            bool created;
            using (var mutex = new Mutex(true, @"Local\AGIS.Desktop.WebView2", out created))
            {
                if (!created)
                {
                    NativeMethods.PostMessage(
                        NativeMethods.HWND_BROADCAST,
                        NativeMethods.WM_AGIS_SHOW,
                        IntPtr.Zero,
                        IntPtr.Zero);
                    return 0;
                }

                Application.Run(new MainForm(options));
                GC.KeepAlive(mutex);
                return exitCode;
            }
        }

        internal static void SetExitCode(int value)
        {
            exitCode = value;
        }

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();
    }

    internal sealed class LaunchOptions
    {
        public string Url;
        public string UserData;
        public string SmokeDirectory;
        public string Workspace;
        public int? OwnedPid;
        public string CheckFile;

        public static LaunchOptions Parse(string[] args)
        {
            var values = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            for (var index = 0; index < args.Length; index++)
            {
                var argument = args[index];
                if (!argument.StartsWith("--", StringComparison.Ordinal))
                    throw new ArgumentException("无法识别的启动参数：" + argument);
                var separator = argument.IndexOf('=');
                if (separator > 2)
                {
                    values[argument.Substring(2, separator - 2)] = argument.Substring(separator + 1);
                    continue;
                }
                var name = argument.Substring(2);
                if (index + 1 >= args.Length || args[index + 1].StartsWith("--", StringComparison.Ordinal))
                    throw new ArgumentException("启动参数缺少值：--" + name);
                values[name] = args[++index];
            }

            int? ownedPid = null;
            string rawPid;
            if (values.TryGetValue("owned-pid", out rawPid))
            {
                int parsed;
                if (!Int32.TryParse(rawPid, out parsed) || parsed <= 0)
                    throw new ArgumentException("--owned-pid 必须是正整数");
                ownedPid = parsed;
            }

            string userData;
            values.TryGetValue("agis-user-data", out userData);
            string smokeDirectory;
            values.TryGetValue("smoke-dir", out smokeDirectory);
            string workspace;
            values.TryGetValue("workspace", out workspace);
            string checkFile;
            values.TryGetValue("check", out checkFile);
            string url;
            values.TryGetValue("url", out url);

            return new LaunchOptions
            {
                Url = url,
                UserData = userData,
                SmokeDirectory = smokeDirectory,
                Workspace = workspace,
                OwnedPid = ownedPid,
                CheckFile = checkFile
            };
        }

        public void Validate()
        {
            Uri parsed;
            if (!Uri.TryCreate(Url, UriKind.Absolute, out parsed) ||
                parsed.Scheme != Uri.UriSchemeHttp ||
                !(parsed.IsLoopback || String.Equals(parsed.Host, "localhost", StringComparison.OrdinalIgnoreCase)))
                throw new ArgumentException("AGIS 客户端只接受本机 http 地址。");
            Url = parsed.GetLeftPart(UriPartial.Authority);
            if (String.IsNullOrEmpty(UserData))
            {
                var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                UserData = Path.Combine(local, "AGIS", "WebView2");
            }
            UserData = Path.GetFullPath(UserData);
            if (!String.IsNullOrEmpty(SmokeDirectory))
                SmokeDirectory = Path.GetFullPath(SmokeDirectory);
            if (!String.IsNullOrEmpty(CheckFile))
                CheckFile = Path.GetFullPath(CheckFile);
            if (!String.IsNullOrEmpty(Workspace))
                Workspace = Path.GetFullPath(Workspace);
        }

        public void WriteCheck(string file)
        {
            var directory = Path.GetDirectoryName(file);
            if (!String.IsNullOrEmpty(directory))
                Directory.CreateDirectory(directory);
            var data = new Dictionary<string, object>
            {
                { "url", Url },
                { "userData", UserData },
                { "smokeDirectory", SmokeDirectory },
                { "ownedPid", OwnedPid }
            };
            File.WriteAllText(
                file,
                new JavaScriptSerializer().Serialize(data),
                new UTF8Encoding(false));
        }
    }

    internal sealed class MainForm : Form
    {
        private readonly LaunchOptions options;
        private readonly WebView2 webView;
        private readonly NotifyIcon tray;
        private readonly Uri allowedOrigin;
        private bool exiting;
        private bool smokeFinished;

        public MainForm(LaunchOptions options)
        {
            this.options = options;
            allowedOrigin = new Uri(options.Url);

            Text = "AGIS · AI 协作工作台";
            Width = 1400;
            Height = 900;
            MinimumSize = new Size(900, 640);
            StartPosition = FormStartPosition.CenterScreen;
            BackColor = Color.FromArgb(245, 245, 243);
            AutoScaleMode = AutoScaleMode.Dpi;
            Icon = CreateIcon();

            webView = new WebView2
            {
                Dock = DockStyle.Fill,
                DefaultBackgroundColor = Color.FromArgb(245, 245, 243)
            };
            Controls.Add(webView);

            tray = new NotifyIcon
            {
                Icon = Icon,
                Text = "AGIS — 关闭窗口后工作继续运行",
                Visible = true
            };
            var menu = new ContextMenuStrip();
            menu.Items.Add("打开 AGIS", null, delegate { ShowClient(); });
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("退出客户端（工作继续）", null, delegate
            {
                exiting = true;
                Close();
            });
            if (options.OwnedPid.HasValue)
            {
                menu.Items.Add("停止本次启动的 AGIS 服务…", null, delegate
                {
                    Task.Run((Action)StopOwnedServiceAndExit);
                });
            }
            tray.ContextMenuStrip = menu;
            tray.DoubleClick += delegate { ShowClient(); };

            Shown += async delegate { await InitializeWebViewAsync(); };
            FormClosing += HandleFormClosing;
            FormClosed += delegate
            {
                tray.Visible = false;
                tray.Dispose();
            };
        }

        protected override void WndProc(ref Message message)
        {
            if (message.Msg == NativeMethods.WM_AGIS_SHOW)
            {
                ShowClient();
                return;
            }
            base.WndProc(ref message);
        }

        private async Task InitializeWebViewAsync()
        {
            try
            {
                Directory.CreateDirectory(options.UserData);
                var environment = await CoreWebView2Environment.CreateAsync(null, options.UserData, null);
                await webView.EnsureCoreWebView2Async(environment);

                var core = webView.CoreWebView2;
                core.Settings.AreDevToolsEnabled = false;
                core.Settings.AreDefaultContextMenusEnabled = false;
                core.Settings.AreBrowserAcceleratorKeysEnabled = true;
                core.Settings.IsStatusBarEnabled = false;
                core.NavigationStarting += HandleNavigationStarting;
                core.NewWindowRequested += HandleNewWindow;
                core.PermissionRequested += HandlePermission;
                core.NavigationCompleted += HandleNavigationCompleted;
                webView.Source = new Uri(options.Url);
            }
            catch (Exception error)
            {
                WriteSmokeError(error);
                MessageBox.Show(
                    "WebView2 初始化失败：\r\n" + error.Message,
                    "AGIS 启动失败",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
                Program.SetExitCode(2);
                exiting = true;
                Close();
            }
        }

        private void HandleNavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs args)
        {
            Uri target;
            if (!Uri.TryCreate(args.Uri, UriKind.Absolute, out target) ||
                !String.Equals(target.GetLeftPart(UriPartial.Authority), allowedOrigin.GetLeftPart(UriPartial.Authority), StringComparison.OrdinalIgnoreCase))
            {
                args.Cancel = true;
            }
        }

        private void HandleNewWindow(object sender, CoreWebView2NewWindowRequestedEventArgs args)
        {
            args.Handled = true;
        }

        private void HandlePermission(object sender, CoreWebView2PermissionRequestedEventArgs args)
        {
            args.State = CoreWebView2PermissionState.Deny;
        }

        private async void HandleNavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs args)
        {
            if (!args.IsSuccess || String.IsNullOrEmpty(options.SmokeDirectory) || smokeFinished)
                return;
            smokeFinished = true;
            try
            {
                await Task.Delay(1500);
                Directory.CreateDirectory(options.SmokeDirectory);
                var script =
                    "JSON.stringify({" +
                    "title:document.title," +
                    "body:document.body.innerText.slice(0,300)," +
                    "node:typeof require," +
                    "uploadAdd:!!document.getElementById('upload-add')," +
                    "layoutReset:!!document.getElementById('layout-reset')" +
                    "})";
                var encodedRenderer = await webView.CoreWebView2.ExecuteScriptAsync(script);
                var serializer = new JavaScriptSerializer();
                var rendererJson = serializer.Deserialize<string>(encodedRenderer);
                var renderer = serializer.Deserialize<Dictionary<string, object>>(rendererJson);

                using (var image = new MemoryStream())
                {
                    await webView.CoreWebView2.CapturePreviewAsync(
                        CoreWebView2CapturePreviewImageFormat.Png,
                        image);
                    File.WriteAllBytes(Path.Combine(options.SmokeDirectory, "window.png"), image.ToArray());
                }

                Close();
                var hiddenAfterClose = !Visible && !IsDisposed;
                ShowClient();
                var restoredAfterTrayShow = Visible && !IsDisposed;

                var report = new Dictionary<string, object>
                {
                    { "url", options.Url },
                    { "workspace", options.Workspace },
                    { "visible", Visible },
                    { "trayAvailable", tray.Visible },
                    { "windowHiddenAfterClose", hiddenAfterClose },
                    { "windowRestoredAfterTrayShow", restoredAfterTrayShow },
                    { "ownedPid", options.OwnedPid },
                    { "title", webView.CoreWebView2.DocumentTitle },
                    { "renderer", renderer },
                    { "webView2", CoreWebView2Environment.GetAvailableBrowserVersionString() },
                    { "userData", options.UserData }
                };
                File.WriteAllText(
                    Path.Combine(options.SmokeDirectory, "report.json"),
                    serializer.Serialize(report),
                    new UTF8Encoding(false));
                exiting = true;
                BeginInvoke(new Action(Close));
            }
            catch (Exception error)
            {
                WriteSmokeError(error);
                Program.SetExitCode(2);
                exiting = true;
                BeginInvoke(new Action(Close));
            }
        }

        private void WriteSmokeError(Exception error)
        {
            if (String.IsNullOrEmpty(options.SmokeDirectory))
                return;
            try
            {
                Directory.CreateDirectory(options.SmokeDirectory);
                var report = new Dictionary<string, object>
                {
                    { "error", error.Message },
                    { "type", error.GetType().FullName }
                };
                File.WriteAllText(
                    Path.Combine(options.SmokeDirectory, "error.json"),
                    new JavaScriptSerializer().Serialize(report),
                    new UTF8Encoding(false));
            }
            catch
            {
            }
        }

        private void HandleFormClosing(object sender, FormClosingEventArgs args)
        {
            if (!exiting)
            {
                args.Cancel = true;
                Hide();
            }
        }

        private void ShowClient()
        {
            if (WindowState == FormWindowState.Minimized)
                WindowState = FormWindowState.Normal;
            Show();
            Activate();
        }

        private void StopOwnedServiceAndExit()
        {
            try
            {
                var baseUrl = options.Url.TrimEnd('/');
                var active = ReadActiveJobs(baseUrl + "/api/jobs");
                if (active.Count > 0)
                {
                    var answer = MessageBox.Show(
                        String.Format("仍有 {0} 项工作正在运行。是否停止这些工作并退出 AGIS 服务？", active.Count),
                        "AGIS 工作仍在运行",
                        MessageBoxButtons.YesNoCancel,
                        MessageBoxIcon.Warning);
                    if (answer != DialogResult.Yes)
                        return;
                    foreach (var id in active)
                        PostEmpty(baseUrl + "/api/jobs/" + Uri.EscapeDataString(id) + "/stop");
                    Thread.Sleep(800);
                }

                try
                {
                    var process = System.Diagnostics.Process.GetProcessById(options.OwnedPid.Value);
                    process.Kill();
                }
                catch (ArgumentException)
                {
                }

                BeginInvoke(new Action(delegate
                {
                    exiting = true;
                    Close();
                }));
            }
            catch (Exception error)
            {
                MessageBox.Show(
                    "停止服务失败：" + error.Message,
                    "AGIS",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
            }
        }

        private static List<string> ReadActiveJobs(string url)
        {
            var request = (HttpWebRequest)WebRequest.Create(url);
            request.Timeout = 2500;
            request.ReadWriteTimeout = 2500;
            using (var response = (HttpWebResponse)request.GetResponse())
            using (var reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
            {
                var jobs = new JavaScriptSerializer().Deserialize<List<Dictionary<string, object>>>(reader.ReadToEnd());
                var active = new List<string>();
                foreach (var job in jobs)
                {
                    object status;
                    object finished;
                    if (!job.TryGetValue("status", out status) ||
                        !job.TryGetValue("finishedAt", out finished))
                        continue;
                    if (finished == null && (String.Equals(Convert.ToString(status), "running", StringComparison.OrdinalIgnoreCase) ||
                        String.Equals(Convert.ToString(status), "cancelling", StringComparison.OrdinalIgnoreCase)))
                        active.Add(Convert.ToString(job["id"]));
                }
                return active;
            }
        }

        private static string ReadClientToken(string url)
        {
            var endpoint = new Uri(url).GetLeftPart(UriPartial.Authority) + "/api/client-session";
            var request = (HttpWebRequest)WebRequest.Create(endpoint);
            request.Headers["X-AGIS-Client"] = "1";
            request.Timeout = 2500;
            request.ReadWriteTimeout = 2500;
            using (var response = (HttpWebResponse)request.GetResponse())
            using (var reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
            {
                var result = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(reader.ReadToEnd());
                return Convert.ToString(result["token"]);
            }
        }

        private static void PostEmpty(string url)
        {
            var request = (HttpWebRequest)WebRequest.Create(url);
            request.Method = "POST";
            request.Headers["X-AGIS-Client-Token"] = ReadClientToken(url);
            request.ContentType = "application/json";
            request.Timeout = 2500;
            request.ReadWriteTimeout = 2500;
            var body = Encoding.UTF8.GetBytes("{}");
            request.ContentLength = body.Length;
            using (var stream = request.GetRequestStream())
                stream.Write(body, 0, body.Length);
            using (var response = (HttpWebResponse)request.GetResponse())
            {
            }
        }

        private static Icon CreateIcon()
        {
            using (var bitmap = new Bitmap(32, 32))
            using (var graphics = Graphics.FromImage(bitmap))
            {
                graphics.Clear(Color.FromArgb(35, 101, 73));
                using (var brush = new SolidBrush(Color.White))
                {
                    var points = new[]
                    {
                        new PointF(16, 5), new PointF(19, 13), new PointF(27, 16),
                        new PointF(19, 19), new PointF(16, 27), new PointF(13, 19),
                        new PointF(5, 16), new PointF(13, 13)
                    };
                    graphics.FillPolygon(brush, points);
                }
                return Icon.FromHandle(bitmap.GetHicon());
            }
        }
    }

    internal static class NativeMethods
    {
        public static readonly int WM_AGIS_SHOW =
            RegisterWindowMessage("AGIS_WEBVIEW_SHOW");
        public static readonly IntPtr HWND_BROADCAST = new IntPtr(0xffff);

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        public static extern int RegisterWindowMessage(string value);

        [DllImport("user32.dll")]
        public static extern bool PostMessage(IntPtr window, int message, IntPtr wParam, IntPtr lParam);
    }
}
