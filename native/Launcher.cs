using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;
using System.Threading;
class Launcher {
 [STAThread] static void Main(string[] args) {
  string root=AppDomain.CurrentDomain.BaseDirectory;
  string node=Path.Combine(root,"runtime","node.exe");
  if(!File.Exists(node))node="node.exe";
  var p=new ProcessStartInfo(node,"desktop-launch.mjs");
  p.UseShellExecute=false;p.WorkingDirectory=root;p.CreateNoWindow=true;
  p.EnvironmentVariables["SLID_DESKTOP"]="1";
  if(args.Length>0 && Directory.Exists(args[0]))p.Arguments+=" \""+Path.GetFullPath(args[0]).TrimEnd('\\')+"\"";
  try{
   using(var proc=Process.Start(p)){
    proc.WaitForExit();
    if(proc.ExitCode!=0)MessageBox.Show("Slid Code could not open. Check Edge and the selected project directory.","Slid Code",MessageBoxButtons.OK,MessageBoxIcon.Warning);
   }
  } catch(Exception){MessageBox.Show("Extract the complete Slid Code folder before opening the app.","Slid Code");}
 }
}
