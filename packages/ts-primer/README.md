# @tutorial/ts-primer

Part 0：TypeScript 速通 demo —— 事件总线 + 插件注册。

这是 mini-harness 的雏形，也是 TS 核心概念的速通教材。

## 运行

```sh
# 跑 demo（看插件注册/卸载/回滚的完整流程）
pnpm --filter @tutorial/ts-primer exec tsx src/demo.ts

# 跑测试
pnpm --filter @tutorial/ts-primer test
```

## 文件

| 文件 | 教的 TS 概念 | 对应 dsh 理念 |
|---|---|---|
| `src/types.ts` | type vs interface、泛型、联合类型、函数类型 | Disposable、Plugin 契约 |
| `src/event-bus.ts` | 泛型约束 `K extends keyof E`、Map/Set、async | typed events |
| `src/context.ts` | class、private/readonly、泛型方法 | shared context（ctx） |
| `src/plugin-registry.ts` | async/await、Disposable 组合 | 万物皆插件 + 可逆 effect |
| `src/demo.ts` | 串起来跑 | 完整生命周期 |

详细讲解见 [`docs/00-ts-primer/README.md`](../../../docs/00-ts-primer/README.md)。