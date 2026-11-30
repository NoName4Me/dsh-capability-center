# Repository Guidelines

- 提交信息遵循 Conventional Commits，类型后的描述使用中文。
- 开发或验证能力时，参照 [内网终端环境](DESIGN.md#内网终端环境)中的 Windows 和 DSH 版本对应关系。

- 当前一体部署、上传协议与离线制品边界遵循[完整交互文档](docs/capability-center.html)和[目标架构](docs/architecture/target-design.md)；未按[部署与联调](docs/development/offline-deployment.md)完成实机验证的功能不得标注为已验证。
- 官方能力独立构建、版本与发布；禁止在客户端实现 pnpm/pip 已提供的依赖求解，禁止提交私服凭据。
