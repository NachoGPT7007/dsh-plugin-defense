# broken-plugin —— 回归测试样本

它声明依赖一个不存在的服务：

```js
export const inject = ['aServiceThatNeverExists']
```

按 cordis 的注入语义，`apply` 永远不会被调用，**且不产生任何可观测信号**：entry 在、fiber 状态正常、没有异常。

## 用法

把它临时注入（不要写进正式清单），然后看探针的结果：

- **失效的探针**：报告一切正常 —— 因为它读的是 `fiber.state`
- **有效的探针**：报出 `aServiceThatNeverExists` 缺失 —— 因为它比对的是 `inject` 声明与实际服务

验证完记得卸载，不要留在装配里。
