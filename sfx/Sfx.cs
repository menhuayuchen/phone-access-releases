// 轻屏 · 自解压启动器（SFX）
//
// 设计：
//   exe 自身末尾追加三样东西：[zip 数据][trailer 32 字节]
//   trailer = magic(16) + zipOffset(int64) + zipLength(int64)
//   运行时不读整个 exe（约 130MB），只读末尾 32 字节定位，再把 zip 段拷成临时文件解压。
//
// 用法：
//   PhoneAccess-Setup.exe                    安装前弹「免责声明 + 配置要求 + 同意勾选」，同意后才解压安装
//   PhoneAccess-Setup.exe --force-ui         即使已安装也弹一次（更新说明/验收用）
//   PhoneAccess-Setup.exe --silent           不弹窗直接装（自动化/自测用，绝不用于分发给客户）
//   PhoneAccess-Setup.exe --extract-only D:\out   只解压，不运行（build-sfx.ps1 自验证用）
//   PhoneAccess-Setup.exe --no-run           解压但打印目录，不运行
//
// 为什么要有这道弹窗（2026-10-30 用户要求）：
//   · 免责声明不能"一股脑全摆出来"——折叠起来，用户点开才看，但必须主动勾选同意才放行；
//   · 配置要求（系统版本/内存/管理员权限/网络）必须在装之前说清楚，避免装完不能用再来找售后；
//   · 已安装的机器按"升级"处理，跳过弹窗（不然每次更新都要再点一次，老客户会烦）。
//
// 编译：csc /target:exe /codepage:65001 /optimize /r:System.Windows.Forms.dll /r:System.Drawing.dll ...
// 全部源码给 csc.exe 编译，必须 UTF-8 with BOM（/codepage:65001），否则中文变乱码。

using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

static class Sfx
{
    static readonly byte[] Magic = Encoding.ASCII.GetBytes("PAZIPPAYLOAD0001"); // 16 字节
    const int TrailerSize = 32;

    // 隐藏双击时闪出来的黑色控制台窗口（--extract-only 自验证时要保留输出，所以按需隐藏）
    [DllImport("kernel32.dll")]
    static extern IntPtr GetConsoleWindow();
    [DllImport("user32.dll")]
    static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    const int SwHide = 0;
    const int SwShow = 5;

    // ---- 免责声明正文（折叠后展示；完整版随安装包分发为「免责声明.md」）----------------
    static readonly string[] DisclaimerLines = new string[]
    {
        "1. 用途：本软件用于把你自己的电脑画面与操作同步到你自己的手机/平板上。",
        "2. 禁止：未经设备所有人明确同意，用它查看或操作他人电脑，属于违法行为，后果自负。",
        "3. 数据：画面、声音、键鼠事件只在你主动发起连接时，点对点传输到你的设备；",
        "   软件不设后门、不上传你的截图或文件、不做远程遥控回连。",
        "4. 组件：安装包内含 Node.js、Tailscale 等第三方组件，它们按各自的开源/商业许可分发。",
        "5. 网络：需要你自己的局域网或 tailnet 连接；公网访问能力取决于你的网络环境。",
        "6. 风险：远程操作可能造成误点、误删。请自行做好备份，本软件不承担数据丢失责任。",
        "7. 授权：破解、反编译、转售、去除授权提示均属违约；许可证仅限一台电脑使用。",
        "8. 隐私：本软件不含遥测；只有你主动点「检查更新」时才会联网查询版本。",
        "9. 卸载：从「设置-应用」或安装目录的「卸载」即可移除，卸载不保留后台进程。"
    };

    static readonly string RequirementsText =
        "• Windows 10 / 11（64 位）\r\n" +
        "• 内存 4 GB 以上（推荐 8 GB）\r\n" +
        "• 首次安装需要管理员权限（会弹一次 UAC 授权框）\r\n" +
        "• 安装位置：默认 %LOCALAPPDATA%\\PhoneAccess，也可自己选一个你有写权限的目录（不写系统目录）\r\n" +
        "• 手机与电脑在同一局域网，或都加入同一个 tailnet\r\n" +
        "• 抓屏/编码会占用一部分 CPU，2560 宽档位建议 4 核以上";

    static int Main(string[] args)
    {
        // 2026-11-09：控制台按 UTF-8 输出。Sfx.cs 是 UTF-8 with BOM 且用 /codepage:65001 编译，
        // 不设这一行时中文会按控制台默认代码页（GBK/437）解释，客户看到的是"瑙ｅ帇涓?"这种乱码。
        try { Console.OutputEncoding = new UTF8Encoding(false); } catch { }
        try
        {
            return Run(args);
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine();
            Console.Error.WriteLine("[x] 启动器出错: " + ex.Message);
            Pause();
            return 1;
        }
    }

    static int Run(string[] args)
    {
        string extractOnly = null;
        bool noRun = false;
        bool silent = false;
        bool forceUi = false;

        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--extract-only" && i + 1 < args.Length) { extractOnly = args[i + 1]; i++; }
            else if (args[i] == "--no-run") { noRun = true; }
            else if (args[i] == "--silent") { silent = true; }
            else if (args[i] == "--force-ui") { forceUi = true; }
        }

        bool uiNeeded = (extractOnly == null) && !noRun && !silent;

        // 已安装 = 升级场景，跳过声明弹窗（老客户更新时不该再被拦一次）
        bool installed = uiNeeded && !forceUi && IsInstalled();
        string chosenDir = null;   // 全新安装时用户在弹窗里选的目录；null = 交给 install.ps1 自己定（默认 / 已安装位置）

        if (uiNeeded && !installed)
        {
            IntPtr con = GetConsoleWindow();
            if (con != IntPtr.Zero) { try { ShowWindow(con, SwHide); } catch { } }
            try
            {
                chosenDir = ShowConsentDialog();
                if (chosenDir == null)
                {
                    Console.WriteLine("[i] 未同意条款，安装已取消。");
                    return 2;
                }
            }
            finally
            {
                if (con != IntPtr.Zero) { try { ShowWindow(con, SwShow); } catch { } }
            }
        }

        string self = Process.GetCurrentProcess().MainModule.FileName;
        long zipOffset, zipLength;
        using (FileStream fs = new FileStream(self, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            if (fs.Length < TrailerSize) { Console.Error.WriteLine("[x] 文件不完整"); return 1; }
            fs.Seek(-TrailerSize, SeekOrigin.End);
            byte[] tr = new byte[TrailerSize];
            ReadExact(fs, tr, TrailerSize);
            for (int i = 0; i < 16; i++)
            {
                if (tr[i] != Magic[i]) { Console.Error.WriteLine("[x] 不是有效的安装包（尾部标记不匹配）"); return 1; }
            }
            zipOffset = BitConverter.ToInt64(tr, 16);
            zipLength = BitConverter.ToInt64(tr, 24);
            if (zipOffset <= 0 || zipLength <= 0 || zipOffset + zipLength > fs.Length)
            {
                Console.Error.WriteLine("[x] 包内数据偏移异常，文件可能被截断");
                return 1;
            }
        }

        string dest = extractOnly;
        if (string.IsNullOrEmpty(dest))
        {
            dest = Path.Combine(Path.GetTempPath(), "PhoneAccessSetup_" + DateTime.Now.ToString("yyyyMMdd_HHmmss"));
        }
        Directory.CreateDirectory(dest);

        string tempZip = Path.Combine(Path.GetTempPath(), "PhoneAccessSetup_" + Guid.NewGuid().ToString("N") + ".zip");

        // 2026-11-09：实测在虚拟机上解压 92MB（展开 182MB）要好几分钟。
        // 原来只打一行"正在解压…"然后长时间没动静，用户以为死机了（用户实测反馈"卡在这了"）。
        // 现在复制和解压两个阶段都打百分比，控制台一直在动，用户能看到进度。
        Console.WriteLine("[i] 正在准备安装文件（共 " + (zipLength / 1048576) + " MB）…");
        using (FileStream src = new FileStream(self, FileMode.Open, FileAccess.Read, FileShare.Read))
        using (FileStream dst = new FileStream(tempZip, FileMode.Create, FileAccess.Write))
        {
            src.Seek(zipOffset, SeekOrigin.Begin);
            byte[] buf = new byte[1024 * 256];
            long left = zipLength;
            long done = 0;
            int lastPct = -1;
            while (left > 0)
            {
                int want = (int)Math.Min(buf.Length, left);
                int got = src.Read(buf, 0, want);
                if (got <= 0) break;
                dst.Write(buf, 0, got);
                left -= got;
                done += got;
                int pct = zipLength > 0 ? (int)(done * 100 / zipLength) : 0;
                if (pct != lastPct) { lastPct = pct; WriteProgressLine("[i] 准备中 " + pct + "%"); }
            }
            Console.WriteLine();
        }

        Console.WriteLine("[i] 正在解压安装文件（文件比较多，慢盘上要几分钟，请稍候）…");
        using (ZipArchive archive = ZipFile.OpenRead(tempZip))
        {
            int total = archive.Entries.Count;
            int n = 0;
            int lastPct = -1;
            foreach (ZipArchiveEntry entry in archive.Entries)
            {
                string target = Path.Combine(dest, entry.FullName);
                if (string.IsNullOrEmpty(entry.Name))
                {
                    Directory.CreateDirectory(target);
                }
                else
                {
                    string dir = Path.GetDirectoryName(target);
                    if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                    entry.ExtractToFile(target, true);
                }
                n++;
                int pct = total > 0 ? (n * 100 / total) : 0;
                if (pct != lastPct) { lastPct = pct; WriteProgressLine("[i] 解压中 " + pct + "%   (" + n + "/" + total + ")"); }
            }
            Console.WriteLine();
        }
        try { File.Delete(tempZip); } catch { }

        // 包结构是 PhoneAccess-xxx\ 一层目录，把它提上来
        string root = dest;
        string[] sub = Directory.GetDirectories(dest);
        if (sub.Length == 1 && File.Exists(Path.Combine(sub[0], "install.cmd")))
        {
            root = sub[0];
        }

        Console.WriteLine("[i] 解压完成: " + root);

        if (extractOnly != null || noRun)
        {
            Console.WriteLine("[i] 已按参数停在解压阶段（未运行安装）。");
            return 0;
        }

        // 2026-11-20：只认 install.ps1，**不再**静默回退到 install.cmd。
        // 为什么：回退时 install.cmd 会因为"旁边没有 install.ps1"而让 PowerShell 以
        // -196608 退出（真实工单 2026-11-20），客户只看到一行英文，我们这边什么都不知道。
        // 现在把"缺文件"这件事直接说清楚，并把目录打出来。
        string installerPs1 = Path.Combine(root, "install.ps1");
        if (!File.Exists(installerPs1))
        {
            Console.WriteLine();
            Console.Error.WriteLine("[x] 解压后的目录里没有 install.ps1（安装器真正要跑的脚本）。");
            Console.Error.WriteLine("    这通常是被安全软件删了文件，或者解压不完整。");
            Console.Error.WriteLine("    目录: " + root);
            Console.Error.WriteLine("    处理：把杀毒软件的拦截关掉后重新运行安装包；还不行就把这张截图发给卖家。");
            Pause();
            return 1;
        }

        Console.WriteLine("[i] 正在启动安装程序…");
        Console.WriteLine();
        ProcessStartInfo psi = new ProcessStartInfo();
        psi.FileName = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "WindowsPowerShell\\v1.0\\powershell.exe");
        if (!File.Exists(psi.FileName)) psi.FileName = "powershell.exe";
        // -NonInteractive：别等回车（脚本里所有 Read-Host 都受它保护）。
        // 注意**不要**在这里加 -NoPause：install.ps1 里 -NoPause 还负责跳过"第 11 步
        // 高性能组件询问"。那是产品行为（客户可以选择装 Moonlight 通道），
        // 2026-11-20 第一版改动里多传了 -NoPause，等于把这个询问悄悄删掉了，已撤掉。
        // -NoLogo：别把 PowerShell 的启动横幅和真正的错误挤在同一个窗口里。
        psi.Arguments = "-NoLogo -NoProfile -ExecutionPolicy Bypass -File \"" + installerPs1 + "\" -NonInteractive";
        if (!string.IsNullOrEmpty(chosenDir)) psi.Arguments += " -InstallTo \"" + chosenDir.TrimEnd('\\') + "\"";

        psi.WorkingDirectory = root;
        psi.UseShellExecute = true;
        int installRc = -1;
        Process p = Process.Start(psi);
        if (p != null)
        {
            try { p.WaitForExit(); installRc = p.ExitCode; } catch { installRc = -1; }
        }

        Console.WriteLine();
        if (p == null)
        {
            Console.WriteLine("[!] 没能启动安装脚本。把这张截图发给卖家。");
        }
        else if (installRc == 0)
        {
            Console.WriteLine("[i] 安装脚本已结束（退出码 0）。");
        }
        else if (installRc < 0)
        {
            // -1 = 没读到；其它负数 = 被关窗口/被安全软件强杀（Windows 给的就是大负数）。
            // 别把 -1073741510 这种数字丢给客户看，只说人话。
            Console.WriteLine("[!] 安装脚本没有正常结束（窗口被关掉，或被安全软件强行结束）。");
            Console.WriteLine("    把这张截图发给卖家；重装时请不要关那个窗口。");
        }
        else
        {
            Console.WriteLine("[!] 安装脚本退出码 " + installRc + "（不是 0，说明安装没有完成）。");
            Console.WriteLine("    把这张截图发给卖家，卖家能看出停在哪一步。");
            // 2026-11-24：失败时把日志尾巴再打一遍（控制台滚走了也能看到），并明确指出报告文件
            try
            {
                string logPath = Path.Combine(Path.GetTempPath(), "lightscreen-install.log");
                if (File.Exists(logPath))
                {
                    string[] tail = File.ReadAllLines(logPath);
                    if (tail.Length > 0)
                    {
                        Console.WriteLine("    ── 安装日志最后 12 行（" + logPath + "）──");
                        int from = Math.Max(0, tail.Length - 12);
                        for (int i = from; i < tail.Length; i++) Console.WriteLine("    " + tail[i]);
                    }
                }
                Console.WriteLine("    完整报告在桌面的「轻屏\\报告」文件夹里：直接把那个 txt 发给卖家即可。");
            }
            catch { }
        }
        Console.WriteLine("[i] 安装程序已结束。");
        Pause();
        return (installRc == 0) ? 0 : ((installRc > 0) ? installRc : 1);
    }

    // 已安装判定：安装目录里有 product.config.json 或 install.cmd。
    // 安装位置与 product.config.json 的 installDir 保持一致（%LOCALAPPDATA%\PhoneAccess）。
    static bool IsInstalled()
    {
        // 2026-11-21：安装位置可以由用户选，所以不能只认默认目录 ——
        // 否则装在 D:\PhoneAccess 的机器会被判成"没装过"，弹窗再问一次；
        // 客户若顺手选了默认目录，就装成两份（旧的那份文件还在、计划任务却指向新的）。
        return ExistingInstallDir() != null;
    }

    // 默认安装位置（全新安装时的预填值）
    static string DefaultInstallDir()
    {
        return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PhoneAccess");
    }

    // 本机已经装在哪：先看「设置-应用」里我们自己写的 InstallLocation（升级靠它认路），
    // 再看默认目录里有没有 product.config.json（兼容老版本装的，那时还没写注册表）。
    // 返回 null = 没装过。
    static string ExistingInstallDir()
    {
        try
        {
            using (Microsoft.Win32.RegistryKey k = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(
                "SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\LightScreen"))
            {
                if (k != null)
                {
                    string loc = k.GetValue("InstallLocation") as string;
                    if (!string.IsNullOrEmpty(loc) && Directory.Exists(loc)) return loc;
                }
            }
        }
        catch { }
        try
        {
            string d = DefaultInstallDir();
            if (File.Exists(Path.Combine(d, "product.config.json")) || File.Exists(Path.Combine(d, "install.cmd"))) return d;
        }
        catch { }
        return null;
    }

    // 校验用户选的目录；返回 null = 通过，否则返回给客户看的原因。
    // 为什么必须校验：程序会往**自己的目录**写日志/密钥/许可证/设备记忆，
    // 所以装到 Program Files 这类"只有管理员能写"的目录 = 装得上、之后跑不起来。
    // 2026-11-23【浏览对话框第三次修·这次彻底不用系统对话框】
    // 客户在 VMware 虚拟机里连续两版都卡：先是 FolderBrowserDialog（旧式 SHBrowseForFolder），
    // 换成 OpenFileDialog（现代 IFileDialog）**仍然在浏览界面卡死**。
    // 真因不在 API 新旧，而在 VMware 的共享文件夹（`\\vmware-host\Shared Folders`）——
    // 任何系统文件对话框在初始化/枚举驱动器时都会去碰它，于是整窗卡住（主窗跟着「未响应」）。
    // 结论：**在虚拟机环境里，系统文件对话框根本不可靠**。改为自绘选择器：
    //   · 只列 `DriveType.Fixed`（本机磁盘），**绝不枚举网络/共享/光驱/软驱**
    //   · 盘符用下拉选，路径用文本框手填（可补充子目录）
    //   · 纯 WinForms 控件，无 COM、无 Shell 枚举，毫秒级打开，任何环境都不会卡
    static string PickFolder(IWin32Window owner, string start)
    {
        string result = null;
        using (Form dlg = new Form())
        {
            dlg.Text = "选择安装位置";
            dlg.FormBorderStyle = FormBorderStyle.FixedDialog;
            dlg.StartPosition = FormStartPosition.CenterParent;
            dlg.MaximizeBox = false;
            dlg.MinimizeBox = false;
            dlg.Width = 600;
            dlg.Height = 320;
            dlg.Font = new Font("Microsoft YaHei UI", 9F);

            Label lbl1 = new Label();
            lbl1.Text = "① 选一个本机磁盘";
            lbl1.SetBounds(18, 14, 540, 22);

            ComboBox drives = new ComboBox();
            drives.DropDownStyle = ComboBoxStyle.DropDownList;
            drives.SetBounds(18, 38, 540, 28);
            try
            {
                // 2026-11-23【关键】：这里**不能用** `DriveInfo.GetDrives()` + `d.DriveType` ——
                // 那两个 API 会做真实 IO（查询每个卷的介质/网络状态），在 VMware 虚拟机上碰到
                // `\\vmware-host\Shared Folders` 这类共享时会**阻塞**，照样把窗口卡死。
                // `Environment.GetLogicalDrives()` 只读注册表里的盘符列表，**不做任何卷查询**，
                // 所以在任何环境（虚拟机/断网/坏光驱）都是毫秒级返回。
                foreach (string drv in Environment.GetLogicalDrives())
                {
                    string name = (drv ?? "").TrimEnd('\\');
                    if (name.Length > 0) drives.Items.Add(name);
                }
            }
            catch { }

            Label lbl2 = new Label();
            lbl2.Text = "② 安装目录（可在盘符后面补文件夹名，例如 D:\\PhoneAccess）";
            lbl2.SetBounds(18, 74, 540, 22);

            TextBox pathBox = new TextBox();
            pathBox.SetBounds(18, 98, 540, 28);
            pathBox.Text = (start == null ? "" : start.Trim());

            Label hint = new Label();
            hint.ForeColor = Color.DimGray;
            hint.SetBounds(18, 132, 540, 52);
            hint.Text = "只列本机磁盘，不会去读网络盘 —— 这就是本选择器在任何环境下都能秒开的原因。\r\n"
                      + "默认装在 %LOCALAPPDATA%\\PhoneAccess；想换位置就在这里填一个你有写权限的目录。";

            Button okBtn = new Button();
            okBtn.Text = "确定";
            okBtn.SetBounds(388, 214, 80, 34);
            okBtn.DialogResult = DialogResult.OK;

            Button cancelBtn = new Button();
            cancelBtn.Text = "取消";
            cancelBtn.SetBounds(478, 214, 80, 34);
            cancelBtn.DialogResult = DialogResult.Cancel;

            drives.SelectedIndexChanged += delegate
            {
                try
                {
                    if (drives.SelectedItem != null)
                    {
                        string root = drives.SelectedItem.ToString();
                        string cur = (pathBox.Text ?? "").Trim();
                        if (cur.Length == 0 || !cur.StartsWith(root, StringComparison.OrdinalIgnoreCase))
                            pathBox.Text = root + "\\PhoneAccess";
                    }
                }
                catch { }
            };
            if (drives.Items.Count > 0) drives.SelectedIndex = 0;

            dlg.Controls.Add(lbl1);
            dlg.Controls.Add(drives);
            dlg.Controls.Add(lbl2);
            dlg.Controls.Add(pathBox);
            dlg.Controls.Add(hint);
            dlg.Controls.Add(okBtn);
            dlg.Controls.Add(cancelBtn);
            dlg.AcceptButton = okBtn;
            dlg.CancelButton = cancelBtn;

            if (dlg.ShowDialog(owner) == DialogResult.OK)
            {
                result = (pathBox.Text ?? "").Trim();
                if (result.Length == 0) result = null;
            }
        }
        return result;
    }

    static string ValidateInstallDir(string dir)
    {
        if (dir == null || dir.Trim().Length == 0) return "请选择安装位置。";
        try { dir = Path.GetFullPath(Environment.ExpandEnvironmentVariables(dir.Trim())).TrimEnd('\\'); }
        catch { return "这个路径不合法。"; }
        if (dir.Length <= 3) return "不能直接装在盘符根目录（例如 C:\\）。请再建一层文件夹，例如 D:\\PhoneAccess。";
        string[] bad =
        {
            Environment.GetFolderPath(Environment.SpecialFolder.Windows).TrimEnd('\\'),
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles).TrimEnd('\\'),
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86).TrimEnd('\\'),
            Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData).TrimEnd('\\')
        };
        foreach (string b in bad)
        {
            if (b.Length > 0 && dir.StartsWith(b + "\\", StringComparison.OrdinalIgnoreCase))
                return "不能装在系统目录（Windows / Program Files / ProgramData）里。\r\n"
                     + "本程序要往自己的目录写日志和密钥，标准用户在那里没有写权限，装完会跑不起来。\r\n"
                     + "请换一个你自己的目录，例如 D:\\PhoneAccess。";
        }
        bool createdHere = false;
        try
        {
            if (!Directory.Exists(dir)) { Directory.CreateDirectory(dir); createdHere = true; }
            string probe = Path.Combine(dir, ".pa-writetest-" + Guid.NewGuid().ToString("N") + ".tmp");
            File.WriteAllText(probe, "ok");
            File.Delete(probe);
            // 只是校验，别给客户留个空文件夹（取消安装时它会一直躺在那）
            if (createdHere) { try { Directory.Delete(dir, false); } catch { } }
        }
        catch (Exception ex)
        {
            return "这个目录写不进去：" + ex.Message + "\r\n请换一个有写权限的目录，例如 D:\\PhoneAccess。";
        }
        return null;
    }

    // 实测一段文字按给定宽度换行后的高度（不写死像素；DPI/字体变了也跟着走）
    // 2026-11-21 加：客户反馈"配置要求看不全" —— 根因就是以前写死 104px，而 6 行文本要 ~120px。
    static int MeasureTextH(string text, Font font, int width)
    {
        Size sz = TextRenderer.MeasureText(text, font, new Size(width, int.MaxValue),
            TextFormatFlags.WordBreak | TextFormatFlags.TextBoxControl);
        return sz.Height + 2;
    }

    // ---- 安装前声明弹窗 ---------------------------------------------------------------
    // 结构：标题 -> 一句话说明 -> 配置要求 -> [折叠] 免责声明（点开才显示）-> 同意勾选 -> 按钮
    // 布局：所有 Y 由 Layout() 动态算（见下），**不要**再写死 Location/Size。
    // 关键行为：没勾选「同意」时，安装按钮是禁用的；点关闭/取消 = 不安装。
    static string ShowConsentDialog()
    {
        string chosenDir = null;   // null = 未同意/取消

        using (Form f = new Form())
        {
            f.Text = "轻屏 · 安装";
            f.FormBorderStyle = FormBorderStyle.FixedDialog;
            f.StartPosition = FormStartPosition.CenterScreen;
            f.MaximizeBox = false;
            f.MinimizeBox = false;
            f.AutoScaleMode = AutoScaleMode.Font;
            f.ClientSize = new Size(660, 560);
            f.Font = new Font("Microsoft YaHei UI", 9f);
            f.TopMost = true;

            Label title = new Label();
            title.Text = "安装前请先阅读并同意";
            title.Font = new Font("Microsoft YaHei UI", 15f, FontStyle.Bold);
            title.AutoSize = true;
            title.Location = new Point(24, 20);
            f.Controls.Add(title);

            Label intro = new Label();
            intro.Text = "本程序会把这台电脑的画面与操作同步到你的手机/平板。请先确认下面的配置要求，并阅读免责声明。";
            intro.AutoSize = false;   // 高度由 Layout() 实测
            f.Controls.Add(intro);

            GroupBox req = new GroupBox();
            req.Text = "配置要求";
            f.Controls.Add(req);

            // 2026-11-21（客户反馈"可以让用户自己选安装位置"）：安装位置一行。
            // 默认仍是 %LOCALAPPDATA%\PhoneAccess，想换就点「浏览…」。
            Label dirLabel = new Label();
            dirLabel.Text = "安装位置：";
            dirLabel.AutoSize = true;
            f.Controls.Add(dirLabel);

            TextBox dirBox = new TextBox();
            f.Controls.Add(dirBox);

            Button browse = new Button();
            browse.Text = "浏览…";
            f.Controls.Add(browse);

            Label dirHint = new Label();
            dirHint.ForeColor = Color.DimGray;
            dirHint.AutoSize = false;
            f.Controls.Add(dirHint);

            Label reqText = new Label();
            reqText.Text = RequirementsText;
            reqText.AutoSize = false;   // 高度由 Layout() 实测
            req.Controls.Add(reqText);

            Button toggle = new Button();
            toggle.Text = "▼ 展开免责声明（建议阅读，共 " + DisclaimerLines.Length + " 条）";
            toggle.TextAlign = ContentAlignment.MiddleLeft;
            toggle.FlatStyle = FlatStyle.System;
            f.Controls.Add(toggle);

            TextBox disclaimer = new TextBox();
            disclaimer.Multiline = true;
            disclaimer.ReadOnly = true;
            disclaimer.ScrollBars = ScrollBars.Vertical;
            disclaimer.WordWrap = true;
            disclaimer.BackColor = Color.White;
            disclaimer.Visible = false;
            disclaimer.Text = string.Join("\r\n", DisclaimerLines);
            f.Controls.Add(disclaimer);

            CheckBox agree = new CheckBox();
            agree.Text = "我已阅读并同意上述免责声明与许可条款";
            agree.AutoSize = true;
            agree.Enabled = true;                 // 2026-10-30 用户要求：一开始就能勾，不强制先展开
            f.Controls.Add(agree);

            Label hint = new Label();
            hint.Text = "提示：只写入你选的安装目录（默认 %LOCALAPPDATA%\\PhoneAccess），不改系统目录；装完可在「设置-应用」里卸载。";
            hint.ForeColor = Color.DimGray;
            f.Controls.Add(hint);

            Button install = new Button();
            install.Text = "同意并继续安装";
            install.Enabled = false;
            f.Controls.Add(install);

            Button cancel = new Button();
            cancel.Text = "取消";
            f.Controls.Add(cancel);

            // 已装过 -> 锁定目录（原地升级）；全新安装 -> 预填默认值并允许改。
            // 锁定这条很重要：升级时另选目录 = 装成两份，旧计划任务被改指新目录、
            // 旧文件留在原地，客户以后卸载只会删掉一份。
            string existing = ExistingInstallDir();
            bool dirLocked = existing != null;
            dirBox.Text = dirLocked ? existing : DefaultInstallDir();
            dirBox.ReadOnly = dirLocked;
            browse.Enabled = !dirLocked;
            dirHint.Text = dirLocked
                ? "本机已安装在这个目录，本次为原地升级（位置不可改，避免装成两份）。"
                : "默认装到当前用户目录；也可以点「浏览…」换一个你自己的、有写权限的文件夹（不要选 Program Files）。";

            const int padX = 26;
            const int innerW = 608;
            const int reqInnerW = 584;

            // 唯一的一处布局：无论折叠/展开、无论 DPI，都按实测文字高度从上往下串。
            Action layout = delegate
            {
                int y = 20;

                title.Location = new Point(24, y);
                y = title.Bottom + 14;

                intro.Location = new Point(padX, y);
                intro.Size = new Size(innerW, MeasureTextH(intro.Text, intro.Font, innerW));
                y = intro.Bottom + 8;

                req.Location = new Point(padX, y);
                int reqH = MeasureTextH(RequirementsText, req.Font, reqInnerW);
                reqText.Location = new Point(12, 22);
                reqText.Size = new Size(reqInnerW, reqH);
                req.Size = new Size(innerW, reqH + 30);   // +30 = GroupBox 标题栏 + 上下留白
                y = req.Bottom + 8;

                dirLabel.Location = new Point(padX, y + 6);
                browse.Size = new Size(78, 26);
                browse.Location = new Point(padX + innerW - 78, y);
                dirBox.Location = new Point(dirLabel.Right + 6, y + 2);
                dirBox.Size = new Size(browse.Left - 6 - (dirLabel.Right + 6), 24);
                y = browse.Bottom + 4;

                dirHint.Location = new Point(padX, y);
                dirHint.Size = new Size(innerW, MeasureTextH(dirHint.Text, dirHint.Font, innerW));
                y = dirHint.Bottom + 10;

                toggle.Location = new Point(padX, y);
                toggle.Size = new Size(innerW, 32);
                y = toggle.Bottom + 4;

                if (disclaimer.Visible)
                {
                    disclaimer.Location = new Point(padX, y);
                    // 免责声明按内容测，但最多 260px（再高就靠它自己的垂直滚动条）
                    int dH = MeasureTextH(disclaimer.Text, disclaimer.Font, innerW - 24) + 8;
                    disclaimer.Size = new Size(innerW, Math.Min(260, dH));
                    y = disclaimer.Bottom + 8;
                }
                else
                {
                    // 折叠态必须**压成 0 高**：否则它停在 (0,0) 的默认尺寸上，
                    // 某些绘制路径（DrawToBitmap / 远程桌面重绘）会把第一行漏到窗口左上角。
                    disclaimer.Size = new Size(innerW, 0);
                }

                agree.Location = new Point(padX, y);
                y = agree.Bottom + 6;

                hint.Location = new Point(padX, y);
                hint.Size = new Size(innerW, MeasureTextH(hint.Text, hint.Font, innerW));
                y = hint.Bottom + 14;

                cancel.Size = new Size(82, 34);
                cancel.Location = new Point(padX + innerW - 82, y);
                install.Size = new Size(140, 34);
                install.Location = new Point(cancel.Left - 8 - 140, y);
                y = install.Bottom + 16;

                f.ClientSize = new Size(660, y);
            };

            toggle.Click += delegate
            {
                if (!disclaimer.Visible)
                {
                    disclaimer.Visible = true;
                    toggle.Text = "▲ 收起免责声明";
                }
                else
                {
                    disclaimer.Visible = false;
                    toggle.Text = "▼ 展开免责声明（建议阅读，共 " + DisclaimerLines.Length + " 条）";
                    // 收起后仍然保留勾选状态，只是回到上面
                }
                layout();
            };

            layout();   // 首帧按实测高度摆一次

            agree.CheckedChanged += delegate
            {
                install.Enabled = agree.Checked;
            };

            browse.Click += delegate
            {
                // 2026-11-23【第三次修】：VMware 里 FolderBrowserDialog 和 OpenFileDialog **都会卡**，
                // 因为它们初始化时要枚举驱动器/网络（`\\vmware-host\Shared Folders` 是经典卡点）。
                // 换成自绘选择器：只列本机磁盘，纯 WinForms 控件，无 Shell 枚举 → 任何环境秒开。
                try
                {
                    string picked = PickFolder(f, dirBox.Text);
                    if (!string.IsNullOrEmpty(picked)) dirBox.Text = picked;
                }
                catch (Exception ex)
                {
                    MessageBox.Show(f, "选择文件夹时出错：" + ex.Message + "\r\n你可以在输入框里直接手动填写路径。",
                        "提示", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                }
            };

            install.Click += delegate
            {
                if (!agree.Checked) return;
                string dir = dirBox.Text;
                if (!dirLocked)
                {
                    string why = ValidateInstallDir(dir);
                    if (why != null)
                    {
                        MessageBox.Show(f, why, "安装位置不能用", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                        return;
                    }
                }
                chosenDir = dir.Trim();
                f.Close();
            };

            cancel.Click += delegate
            {
                chosenDir = null;
                f.Close();
            };

            f.AcceptButton = install;
            f.CancelButton = cancel;

            // 默认焦点放在"展开免责声明"，让人先看到免责声明再往下走
            f.ActiveControl = toggle;

            f.ShowDialog();
        }

        return chosenDir;
    }

    static void ReadExact(Stream s, byte[] buf, int count)
    {
        int off = 0;
        while (off < count)
        {
            int got = s.Read(buf, off, count - off);
            if (got <= 0) throw new EndOfStreamException();
            off += got;
        }
    }

    // 原地重画（\r）必须把整行补齐到固定宽度：
    // 新内容比旧内容短时，尾部会留下上一帧的字，看起来就是"文字重叠"。
    // 宽度按**显示格数**算（中文占 2 格），否则中文行永远补不对。
    static int DisplayWidth(string s)
    {
        int w = 0;
        foreach (char c in s) { w += (c > 127) ? 2 : 1; }
        return w;
    }

    static void WriteProgressLine(string text)
    {
        const int Width = 50;
        int w = DisplayWidth(text);
        if (w < Width) { text = text + new string(' ', Width - w); }
        Console.Write("\r" + text);
    }

    static void Pause()
    {
        try
        {
            if (Environment.UserInteractive)
            {
                Console.WriteLine("按回车键关闭…");
                Console.ReadLine();
            }
        }
        catch { }
    }
}
