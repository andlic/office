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
