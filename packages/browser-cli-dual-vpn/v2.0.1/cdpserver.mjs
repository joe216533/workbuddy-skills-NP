// cdpserver.mjs —— 兼容入口（v2.0.1 起）
//
// 为什么改成一个转发文件：
//   旧版这里是与 runtime/proxy-server.mjs **并行**的第二份实现（PowerShell Start-Process 起 Chrome、
//   顶层 throw 启动、没有 health 命令、Chrome 死后服务不知道）。两条路径行为不一致，
//   直接导致两类事故（2026-11-30 异机实测）：
//     ① up 报 PASS 后 10-60s 内 Chrome 消失、CDP/API 全 ECONNREFUSED；
//     ② status 仍显示 STARTED（登记状态与进程事实脱节）。
//   从 v2.0.1 起 Chrome 拉起与存活核验只有一份实现：runtime/proxy-server.mjs。
//   本文件保留文件名仅为向后兼容（旧文档/旧脚本可能仍指向 cdpserver.mjs），实现全部转发。
//
// 用法不变：node cdpserver.mjs   （环境变量同 runtime/proxy-server.mjs）
import './runtime/proxy-server.mjs';
