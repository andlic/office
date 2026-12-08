# build_tools


## 快速开始



# 直接：
cd $DS_ROOT/build_tools    # DS_ROOT 默认指向 DocumentServer/

# 一键全量编译(代码没有修改不需要执行)
python3 build_all.py

# 重打 Docker 镜像 + 热替换容器
sudo ./docker_build_reload.sh


## 迁移机器

把整个 `DocumentServer/` 目录拷到新机器（`build_tools/` 在源码仓库内，跟随移动）。新机器只需：

```bash
# 1. 系统工具（apt）
sudo apt install -y build-essential cmake ninja-build python3 \
    default-jdk-headless git curl

# 2. Node.js（如果 build_tools/tools/linux/node/ 也一并拷过来，跳过 A.2）
# 3. 编译 v8（如果 /home/hjg/v8/ 也拷过来，且 libv8_monolith.a 存在，跳过 A.3）

cd build_tools
python3 build_all.py        # 编译
./docker_build.sh           # 打镜像
sudo ./docker_build_reload.sh
```

完整步骤见 [MANUAL.md](./MANUAL.md)。

## AI 写作助手插件

`sdkjs-plugins/plugin-aiwriter/` 是一个自定义的 ONLYOFFICE 插件，停在编辑器右侧
面板里，用大模型润色/扩写/精简/续写/翻译/总结选中的文字，并把结果写回文档。

模型请求不直接从浏览器发（`api.anthropic.com` 的 CORS 预检返回 403，密钥也不能
进浏览器），而是走 DocumentServer 自带的 `/ai-proxy`：它用编辑器会话令牌鉴权，
校验目标 URL 属于已配置的服务商，然后注入服务商凭据并把响应原样流回来。

### 服务端配置

`custom-local.json` 里已经带了 `aiSettings` 骨架（key 是空的）：

```json
"aiSettings": {
  "version": 3,
  "timeout": "5m",
  "providers": {
    "anthropic": {"url": "https://api.anthropic.com", "key": ""}
  },
  "models": [{"id": "claude-opus-5-5", "name": "Claude Opus 5.5"}],
  "actions": {"Chat": {"model": "claude-opus-5-5"}}
}
```

密钥不进镜像。部署时把带 key 的 `aiSettings` 挂进去，entrypoint 启动时会合并进
`/etc/onlyoffice/documentserver/local.json`：

```bash
cat > ai-local.json <<'EOF'
{
  "aiSettings": {
    "providers": {
      "anthropic": {"url": "https://api.anthropic.com", "key": "sk-ant-..."}
    }
  }
}
EOF

docker run -d --name onlyoffice-documentserver -p 80:80 \
  -v "$PWD/ai-local.json:/etc/onlyoffice/documentserver/ai-local.json:ro" \
  onlyoffice/documentserver:local
```

注意 `aiSettings.actions` 里至少要有一个 action 指定 model，否则服务端不会下发
AI 配置，插件会一直提示"服务端没有下发 AI 配置"。

插件本身的说明（动作列表、模型参数规则、部署方式）见
[`sdkjs-plugins/plugin-aiwriter/README.md`](../sdkjs-plugins/plugin-aiwriter/README.md)。
