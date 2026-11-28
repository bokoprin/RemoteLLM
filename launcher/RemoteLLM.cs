using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;

internal static class RemoteLLM
{
    private static readonly string[] BrowserDirectories =
    {
        @"Microsoft\Edge\Application\msedge.exe",
        @"Google\Chrome\Application\chrome.exe"
    };

    [STAThread]
    private static int Main()
    {
        try
        {
            string root = AppDomain.CurrentDomain.BaseDirectory;
            if (!File.Exists(Path.Combine(root, "scripts", "windows-launch.mjs")))
                throw new InvalidOperationException("RemoteLLM.exe を RemoteLLM のフォルダに置いて開いてください。");

            string node = FindNode();
            Uri url = StartManager(root, node);
            OpenBrowser(url);
            return 0;
        }
        catch (Exception error)
        {
            MessageBox.Show(error.Message, "RemoteLLM", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }

    private static string FindNode()
    {
        string installed = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe");
        if (File.Exists(installed)) return installed;

        string found = FindOnPath("node.exe");
        if (found != null) return found;
        throw new InvalidOperationException("Node.js 24.13.0 以降をインストールしてください。");
    }

    private static void OpenBrowser(Uri url)
    {
        string browser = FindBrowser();
        string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        if (browser == null || local.Length == 0)
        {
            OpenDefaultBrowser(url);
            return;
        }

        string profile = Path.Combine(local, "RemoteLLM", "browser");
        try
        {
            Directory.CreateDirectory(profile);
            string arguments = string.Join(" ", new string[]
            {
                "--app=" + Quote(url.AbsoluteUri),
                "--user-data-dir=" + Quote(profile),
                "--no-first-run",
                "--no-default-browser-check"
            });
            using (Process.Start(new ProcessStartInfo(browser, arguments) { UseShellExecute = false })) { }
        }
        catch (System.ComponentModel.Win32Exception)
        {
            OpenDefaultBrowser(url);
        }
    }

    private static void OpenDefaultBrowser(Uri url)
    {
        try
        {
            using (Process.Start(new ProcessStartInfo(url.AbsoluteUri) { UseShellExecute = true })) { }
        }
        catch (System.ComponentModel.Win32Exception)
        {
            throw new InvalidOperationException("既定のブラウザを開けませんでした。Windows の既定のブラウザ設定を確認してください。");
        }
    }

    private static string FindBrowser()
    {
        foreach (string root in InstalledRoots())
        {
            foreach (string relative in BrowserDirectories)
            {
                string candidate = Path.Combine(root, relative);
                if (File.Exists(candidate)) return candidate;
            }
        }

        string edge = FindOnPath("msedge.exe");
        if (edge != null) return edge;
        return FindOnPath("chrome.exe");
    }

    private static IEnumerable<string> InstalledRoots()
    {
        yield return Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        yield return Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
        yield return Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
    }

    private static string Quote(string value)
    {
        return "\"" + value.Replace("\"", "") + "\"";
    }

    private static string FindOnPath(string fileName)
    {
        string path = Environment.GetEnvironmentVariable("PATH") ?? "";
        foreach (string entry in path.Split(Path.PathSeparator))
        {
            string directory = entry.Trim().Trim('"');
            if (directory.Length < 3 || !Path.IsPathRooted(directory)) continue;
            string candidate;
            try { candidate = Path.Combine(directory, fileName); }
            catch (ArgumentException) { continue; }
            if (File.Exists(candidate)) return candidate;
        }
        return null;
    }

    private static Uri StartManager(string root, string node)
    {
        ProcessStartInfo start = new ProcessStartInfo(node, "scripts/windows-launch.mjs")
        {
            WorkingDirectory = root,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8
        };
        using (Process child = Process.Start(start))
        {
            Task<string> output = child.StandardOutput.ReadToEndAsync();
            Task<string> errors = child.StandardError.ReadToEndAsync();
            if (!child.WaitForExit(35000))
            {
                try { child.Kill(); }
                catch (InvalidOperationException) { }
                throw new InvalidOperationException("RemoteLLM の起動確認がタイムアウトしました。");
            }
            if (child.ExitCode != 0)
            {
                string message = errors.GetAwaiter().GetResult().Trim();
                if (message.Length == 0) message = "RemoteLLM を起動できませんでした。";
                throw new InvalidOperationException(message.Length > 1500 ? message.Substring(0, 1500) : message);
            }
            Uri url;
            if (!Uri.TryCreate(output.GetAwaiter().GetResult().Trim(), UriKind.Absolute, out url) ||
                url.Scheme != Uri.UriSchemeHttp || url.Host != "127.0.0.1" || url.Port < 1024 ||
                url.AbsolutePath != "/" || url.Query.Length != 0 || url.UserInfo.Length != 0 ||
                !System.Text.RegularExpressions.Regex.IsMatch(url.Fragment, @"^#launcher=[A-Za-z0-9_-]{43}\z"))
            {
                throw new InvalidOperationException("RemoteLLM の起動先を確認できませんでした。");
            }
            return url;
        }
    }
}
