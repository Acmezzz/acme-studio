using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;

internal static class Runtime
{
    public static readonly string Root = AppDomain.CurrentDomain.BaseDirectory;

    public static ProcessStartInfo Engine(string[] args, bool redirect)
    {
        string python = Path.Combine(Root, @".venv\Scripts\python.exe");
        if (!File.Exists(python))
            throw new FileNotFoundException(@"未找到 Python 环境。请先运行 src\setup.cmd。");
        var info = new ProcessStartInfo(python,
            "-X utf8 " + Quote(Path.Combine(Root, @"src\engine.py")) + " " + String.Join(" ", args.Select(Quote)));
        info.UseShellExecute = false;
        info.CreateNoWindow = redirect;
        info.RedirectStandardInput = redirect;
        info.RedirectStandardOutput = redirect;
        info.RedirectStandardError = redirect;
        if (redirect) info.StandardOutputEncoding = Encoding.UTF8;
        return info;
    }

    private static string Quote(string arg)
    {
        string quoted = Regex.Replace(arg, "(\\\\*)\"", m => m.Groups[1].Value + m.Groups[1].Value + "\\\"");
        return "\"" + Regex.Replace(quoted, "(\\\\+)$", "$1$1") + "\"";
    }
}
