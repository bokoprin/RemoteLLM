using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;

internal static class RemoteLLM
{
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
            try
            {
                using (Process.Start(new ProcessStartInfo(url.AbsoluteUri) { UseShellExecute = true })) { }
            }
            catch (System.ComponentModel.Win32Exception)
            {
                throw new InvalidOperationException("既定のブラウザを開けませんでした。Windows の既定のブラウザ設定を確認してください。");
            }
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

        string path = Environment.GetEnvironmentVariable("PATH") ?? "";
        foreach (string entry in path.Split(Path.PathSeparator))
        {
            string directory = entry.Trim().Trim('"');
            if (directory.Length < 3 || !Path.IsPathRooted(directory)) continue;
            string candidate;
            try { candidate = Path.Combine(directory, "node.exe"); }
            catch (ArgumentException) { continue; }
            if (File.Exists(candidate)) return candidate;
        }
        throw new InvalidOperationException("Node.js 24.13.0 以降をインストールしてください。");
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
