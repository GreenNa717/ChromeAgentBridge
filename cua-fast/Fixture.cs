// 性能测试专用窗口：只接受测试进程的标准流请求，在屏幕外创建真实的 Windows 控件。
using System;
using System.Drawing;
using System.Threading;
using System.Windows.Forms;

internal sealed class Fixture : Form
{
    private readonly TextBox[] fields = new TextBox[12];

    // 窗口需要可见状态才能由 UIA 枚举，但不占任务栏、不激活、不进入用户视野。
    protected override bool ShowWithoutActivation { get { return true; } }

    // 分布在两列的输入框用来测量跨位置批量操作，名称也是稳定的无障碍标签。
    private Fixture()
    {
        Text = "CAB Cua benchmark";
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        Location = new Point(SystemInformation.VirtualScreen.Right + 80, 100);
        ClientSize = new Size(760, 440);
        for (int i = 0; i < fields.Length; i++)
        {
            fields[i] = new TextBox {
                AccessibleName = "Field" + (100 + i),
                Location = new Point(20 + i % 2 * 370, 20 + i / 2 * 68),
                Width = 320
            };
            Controls.Add(fields[i]);
        }
    }

    // 回读必须发生在 UI 线程，并通过独立于驱动的通道返回；父进程退出时自动关闭。
    private void ReadCommands()
    {
        while (Console.ReadLine() == "read")
        {
            Invoke(new Action(delegate {
                Console.WriteLine(String.Join("|", Array.ConvertAll(fields, field => field.Text)));
            }));
        }
        BeginInvoke(new Action(Close));
    }

    // 只向父进程公开自己的窗口句柄，测试不搜索其他应用。
    protected override void OnShown(EventArgs e)
    {
        base.OnShown(e);
        Console.WriteLine(Handle.ToInt64());
        new Thread(ReadCommands) { IsBackground = true }.Start();
    }

    // 启动普通 WinForms 消息循环，供真实 UIA 服务读取和写入。
    [STAThread]
    private static void Main()
    {
        Application.EnableVisualStyles();
        Application.Run(new Fixture());
    }
}
