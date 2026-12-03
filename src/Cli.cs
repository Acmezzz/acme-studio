using System;
using System.Diagnostics;

internal static class Cli
{
    public static int Main(string[] args)
    {
        try
        {
            using (var child = Process.Start(Runtime.Engine(args, false)))
            {
                child.WaitForExit();
                return child.ExitCode;
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine(ex.Message);
            return 1;
        }
    }
}
