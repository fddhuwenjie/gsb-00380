# `src/graphql/executor.js` 深度技术审查

> 交付物：本文件即完整分析。审查对象为 [executor.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js)，并结合
> [directives.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js)、
> [values.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/values.js)、
> [schema/index.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/schema/index.js)、
> [index.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js) 与
> [newFeatures.test.js](file:///Users/huwenjie/项目/gsb/gsb-00380/test/newFeatures.test.js)。
>
> **本轮所有结论均经过实际运行验证**（启动服务器 + 直接调用 `execute()` 探针 + 跑完整测试套件），非纯静态推断。未修改任何业务/测试代码。

---

## 0. 关键前提校正（必须先读）

用户描述里假设「`test/newFeatures.test.js` 中两个字段级 `@auth` 失败用例」。**实测结论相反：这两个用例当前是绿的。**

实际运行 `node test/newFeatures.test.js` 的结果：

```
📊 New Features Test Results: 27 passed, 0 failed
🎉 All new feature tests passed!
✅ Directives: @auth rejects unauthorized access
✅ Directives: @auth allows access with correct role
```

直接对运行中的服务器发请求也确认了行为（见 §5）：

- 无 `x-user-role` 头：返回 `data.post.author = null` + 一条 `Unauthorized: Authentication required` 错误（`path: ["post","author"]`）。
- 带 `x-user-role: admin`：返回完整 `author`，无错误。

因此本报告的 §5 不会「复述测试输出」，而是解释**这两个测试为什么能通过、通过得有多脆弱、最小错误分支在哪里**，并指出真正的执行器缺陷（§6 的 non-null 冒泡）才是应优先修复的对象。这就是「可直接指导后续修复」的落点。

---

## 1. 架构与职责概览

这是一个不依赖 `graphql-js` 的手写实现。四个模块职责边界如下：

| 层 | 文件 | 职责 | 明确**不**负责 |
|----|------|------|----------------|
| Parser | [parser.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/parser.js) | 把 query 字符串变成 AST（`Kind.*` 节点），提供 `parse`、`Kind` | 不校验类型、不识别 directive 语义 |
| Schema | [schema.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/schema.js) + [schema/index.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/schema/index.js) | 定义 `GraphQLObjectType/NonNull/List/...`、类型系统、`getType/getFields`、内省类型 | 不执行 query，不做鉴权 |
| Directive | [directives.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js) | `DirectiveRegistry` 注册表 + `applyFieldDirectives(After)` 的 before/after 钩子；`auth` 的角色检查钩子在 [directives.js:249-262](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L249-L262) | 不决定字段是否被收集（`@skip/@include` 不在这里） |
| Executor | [executor.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js) | 字段收集、`@skip/@include` 判断、resolver 调用、`completeValue` 类型补全、列表并发、错误/`path` 组装 | 不做变量强制转换（在 [values.js `getVariableValues`](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/values.js#L276) / 服务器层完成） |

**关键职责错位点（后文详述）**：`@auth` 的语义（FIELD_DEFINITION 上的字段级鉴权）被放在 directive 层的 `before` 钩子里以「抛异常」表达，而 executor 的 `executeField` 用一个通用 `try/catch`（[executor.js:178-186](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L186)）吞掉所有异常并统一转成 `INTERNAL_SERVER_ERROR`。鉴权语义与「resolver 内部错误」被混为一谈——这是最小错误分支的所在。

---

## 2. 完整调用链（一次查询从入口到结果）

以 `query { post(id:"1") { title author { name } } }` 为例。

```
execute()                                   executor.js:398
  ├─ 拆 definitions → operation / fragments  :404-420
  ├─ collectUsedVariables(document)          :435  （变量未声明校验）
  ├─ new ExecutionContext(...)               :457  （errors=[] 在此诞生）
  ├─ rootType = schema.getQueryType()        :469
  └─ executeSelectionSet(exe, Query, root, [operation], [])   :485
        │
        ├─ 合并所有 fieldNodes 的子选择集      :290-294
        ├─ collectFields(...)                :297  → { post:[node] }
        └─ for responseName in fields:        :302
              fieldPath = [...path, name]     :303   （path 在此拼接）
              executeField(...).then(r => results[name]=r)   :305-308
              promises.push(...)              :309
           await Promise.all(promises)        :312   （兄弟字段并发）
             │
             └─ executeField(exe, Query, src, [postNode], ["post"])  :135
                   ├─ getFieldDef(schema, Query, "post")   :138 → schema/index.js:151
                   ├─ resolveFn = fieldDef.resolve|默认     :149
                   ├─ buildResolveInfo(...)                 :150  (info.path/parentType/…)
                   ├─ getArgumentValues(...)                :151
                   ├─ try:
                   │    applyFieldDirectives(before 钩子)    :154  → directives.js:128
                   │    result = await resolveFn(...)        :164  → store.getPost("1")
                   │    result = applyFieldDirectivesAfter    :166  → directives.js:192
                   │    return completeValueCatchingError(PostType, ...)  :177
                   └─ catch: push GraphQLError, return null  :178-186
                        │
                        └─ completeValueCatchingError(...)   :189
                              try completeValue(...)          :191
                              catch: push err；若 NonNull 再 throw，否则 return null  :192-206
                                │
                                └─ completeValue(PostType, result, path=["post"])  :209
                                     ├─ NonNull? 否
                                     ├─ result==null? 否
                                     ├─ List? 否；Scalar/Enum? 否
                                     ├─ Interface/Union? 否（Object）
                                     └─ executeSelectionSet(exe, PostType, post, [postNode], ["post"])  :263
                                          → 递归回到 :285，收集 { title, author }
                                             title  → completeValue(NonNull String) → serialize
                                             author → executeField → applyFieldDirectives 触发 @auth
```

**递归闭环**：`executeSelectionSet` → `executeField` → `completeValue` → （对象类型）`executeSelectionSet`。列表则在 `completeValue` 的 `GraphQLList` 分支内对每个元素调 `completeValueCatchingError`。

---

## 3. 关键数据流：errors / path / context / variables / null 的生命周期

### 3.1 `errors`
- **创建容器**：`ExecutionContext` 构造器 `this.errors = []`（[executor.js:26](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L26)）。注意 `execute()` 里另有一个**独立**的局部 `errors=[]`（[executor.js:399](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L399)），仅用于「变量未声明」前置校验（:438），与 `exeContext.errors` **不是同一个数组**。
- **写入点**（全部 `push` 到 `exeContext.errors`）：
  - 字段不存在：[:141](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L141)
  - resolver / after 钩子抛错：[:179-184](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L186)
  - `completeValue` 抛错被兜住：[:193-201](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L192-L206)
  - non-null 违约：[:213](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L213)、抽象类型无法解析：[:254](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L254)
  - 顶层 catch：`unshift` 到最前（[:493-497](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L492-L499)）
- **转换/输出**：`execute()` 末尾把 `GraphQLError` 对象映射成 `{message, path, extensions}` 的普通对象（[:502-508](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L502-L508)）。
- **丢失风险**：错误顺序取决于 **Promise 完成顺序**（§7），不是字段/path 顺序 → 不确定。

### 3.2 `path`
- **诞生**：初始 `[]`（[:490](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L489-L491)）。
- **对象字段拼接**：`[...path, responseName]`（[:303](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L303)）。
- **列表元素拼接**：`[...path, i]`（[:233](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L233)）。
- **携带进错误**：每个 `new GraphQLError(msg, path, ext)` 都带上当前 `path`。已验证 `path:["post","author"]`、`["items",1,"name"]` 均正确生成。

### 3.3 `context`
- 服务器构造：`contextValue = { req, res, loaders, user: header?{role}:null }`（[index.js:209-214](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L209-L214)）。
- 存入 `exeContext.contextValue`（[:24](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L24)），下发到 `resolveFn(source,args,contextValue,info)`（[:164](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L164)）与 directive 钩子（[directives.js:144-152](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L143-L153)）。`user.role` 就是 `authHooks.before` 读取的对象。

### 3.4 `variables`
- 服务器层用 [values.js `getVariableValues`](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/values.js#L276) 强转 → `coercedVariableValues` → 传入 `execute` → 存 `exeContext.variableValues`（[:25](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L25)）。
- 消费点：`shouldIncludeNode`（`@skip/@include`，[:83/:90](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L77-L96)）、`getArgumentValues`（[:129](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L129)）、`getDirectiveArgs`（[directives.js:122](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L122)）。

### 3.5 `null`
`null` 有**三个来源**，其中两个是 bug 温床：
1. `executeField` catch 一律 `return null`（[:186](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L186)）——**不看字段是否 NonNull**。
2. `completeValue` 遇 `result == null` 返回 `null`（[:224](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L222-L224)）。
3. `completeValueCatchingError` 在 nullable 分支 `return null`（[:205](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L205)）。

数据流图（文字版）：

```
resolver 返回值 ──► executeField.try ──► completeValueCatchingError ──► completeValue
                        │(异常)                    │(异常且NonNull再抛)         │
                        ▼                          ▼                          ▼
                    push err                    push err                 生成/返回 null
                    return null  ◄────────────  (nullable) return null      │
                        │                                                    │
                        ▼                                                    │
              executeSelectionSet.results[name] = null ◄────────────────────┘
                        │
                        ▼
                await Promise.all → results 对象 → execute 组装 { data, errors }
```

---

## 4. `@auth` 是如何接线的（parser/schema/directive/executor 职责切分）

1. **Parser**：把 `author { name }` 解析成 Field 节点。**query 里没有 `@auth`**，所以 parser 完全不涉及 `@auth`。
2. **Schema**：`@auth(role:"admin")` 是**手写**在 `Post.author` 的字段配置里的 AST 形状对象（[schema/index.js:81-93](file:///Users/huwenjie/项目/gsb/gsb-00380/src/schema/index.js#L81-L93)）：
   ```js
   author: {
     type: UserType,   // 注意：可空，不是 NonNull —— 这点对 §5 极关键
     directives: [{ kind:'Directive', name:{value:'auth'},
                    arguments:[{name:{value:'role'}, value:{kind:'StringValue', value:'admin'}}] }],
     resolve: (post,_a,ctx)=> ctx.loaders?.user?.load(post.authorId) ?? store.getUser(post.authorId),
   }
   ```
   即 `fieldDef.directives` 之所以有值，纯粹因为 schema 作者手动内联了 AST 节点。**SDL 路径 `buildSchema` 不会拷贝 directive**（[schema.js:804-820](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/schema.js#L659) 段的 field config 只写 name/description/type/args），所以若改用 SDL 定义 schema，`@auth` 会被静默丢弃。
3. **Directive**：`executeField` 在 resolve 前调用 `applyFieldDirectives`（[executor.js:154-162](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L154-L162)），它遍历 `fieldDef.directives`（[directives.js:162-187](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L162-L187)），查到 `auth` 的 `before` 钩子并执行。钩子在 `!user` 或 `user.role!==role` 时 `throw new Error(...)`（[directives.js:254-260](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L254-L260)），**不带 extensions**。
4. **Executor**：钩子抛出的异常落进 `executeField` 的通用 catch（[:178-186](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L186)），被包成 `GraphQLError(message, path, { code:'INTERNAL_SERVER_ERROR' })`，push 进 errors，`author` 字段返回 `null`。

---

## 5. 两个字段级 `@auth` 用例的逐步根因

### 用例 A — “@auth rejects unauthorized access”（[test:527-546](file:///Users/huwenjie/项目/gsb/gsb-00380/test/newFeatures.test.js#L527-L546)）

**它当前通过**。逐步追踪（实测 curl 输出）：

```
data: { post: { author: null, title: "First Post" } }
errors: [{ message:"Unauthorized: Authentication required",
           path:["post","author"], extensions:{ code:"INTERNAL_SERVER_ERROR" } }]
```

- 无头 → `context.user = null`（[index.js:213](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L213)）。
- `executeField("author")` → `applyFieldDirectives` → `authHooks.before` 命中 `if (!user) throw`（[directives.js:254-256](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L254-L256)）。
- 异常被 `executeField` catch（[:178](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178)），push 错误，`return null`（[:186](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L186)）。
- 因为 `Post.author` 是**可空**类型（`UserType`，非 `NonNull`），`null` 是合法值 → `post` 对象不被摧毁 → 返回**部分数据 + 一条错误**。
- 测试断言只要求「存在某条 message 含 `Unauthorized` 或 `role`」（[test:539-542](file:///Users/huwenjie/项目/gsb/gsb-00380/test/newFeatures.test.js#L539-L542)），故通过。

**最小错误分支 / 隐患**（这才是要修的）：
1. `authHooks.before` 抛的是裸 `Error`，无 `extensions` → 在 [executor.js:182](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L182) 被赋默认 `INTERNAL_SERVER_ERROR`。**鉴权失败被伪装成服务器内部错误**，语义错误（应为 `FORBIDDEN`/`UNAUTHENTICATED`），且与真正的 resolver 崩溃无法区分。测试之所以没抓到，是因为断言看的是 message 而非 code。
2. 该测试的绿色**依赖 `author` 恰好可空**。一旦把 `author` 改成 `UserType!`，§6 的 non-null 冒泡 bug 会让整份响应行为异常（错误被吞、data 结构不符合规范）。也就是说这条测试是「幸存者」，不是「正确性证明」。

### 用例 B — “@auth allows access with correct role”（[test:548-566](file:///Users/huwenjie/项目/gsb/gsb-00380/test/newFeatures.test.js#L548-L566)）

**它也通过**，且几乎是 trivial：
- `x-user-role: admin` → `context.user = { role:'admin' }`（[index.js:213](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L213)）。
- `authHooks.before`：`user` 存在且 `user.role('admin') === requiredRole('admin')` → 不抛。
- resolve 正常返回 author → `data.post.author = { name:'Alice' }`，无错误。

**隐患**：`requiredRole` 来自 `directiveArgs.role`，由 [getDirectiveArgs](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L106) 从手写 AST 解析；`user.role` 直接取自**未经验证的请求头**（[index.js:213](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L213)）。任何客户端自称 `admin` 即通过——这是安全问题，但不属于 executor 缺陷，此处记录以免遗漏。此外 role 判断用严格 `===`（[directives.js:258](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L258)），不支持角色层级/多角色。

**职责小结**：parser 无关；schema 提供 `fieldDef.directives`（且仅程序化 schema 提供）；directive 层负责判定并抛错；executor 的唯一 bug 面是「如何对待这个抛错」——它错误地统一降级为 500 且不感知 NonNull。

---

## 6. 手工推演：`[Item!]!` 中第 2 个元素的 NonNull 子字段抛错

场景：`items: [Item!]!`，`Item.name: String!`，第二个元素的 `name` resolver 抛错。查询 `{ items { name } }`。

### 6.1 规范期望
- `items[1].name` 是 `String!` 抛错 → 该字段错误，`name` 置 null → 向上冒泡把 `items[1]`（`Item!`）整体置 null → 但列表元素类型是 `Item!`（NonNull），null 元素不允许 → 冒泡把整个 `items` 列表置 null → `items` 是 `[Item!]!`（NonNull 列表）→ 继续冒泡到根 → **`data: null`**。
- 期望结果：
  ```json
  { "data": null,
    "errors": [ { "message": "...", "path": ["items", 1, "name"] } ] }
  ```
  只有一条错误，`path=["items",1,"name"]`，null 冒泡范围 = 一路到根。

### 6.2 当前实现实测（抛错版本，已用探针验证）
```json
{ "data": { "items": [ { "name": "ok0" }, { "name": null }, { "name": "ok2" } ] },
  "errors": [ { "message": "boom on item 1", "path": ["items", 1, "name"] } ] }
```
**完全错误**：`data` 未变 null，`items[1]` 未变 null，`name` 停在 null，冒泡范围 = 0 层。

### 6.3 逐行对照根因（抛错路径）
1. 叶子 `executeField("name")`：resolver `throw`。进入 catch（[executor.js:178-186](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L186)）→ push 错误（path 正确）→ **`return null`**。
2. **致命点**：catch 直接返回 null，**从不检查 `fieldDef.type instanceof GraphQLNonNull`**。`name` 是 `String!`，本应触发 non-null 违约并抛出，但抛错路径绕过了 `completeValue` 的 NonNull 检查（[:210-218](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L210-L218)），因为 `completeValue` 根本没被调到。
3. `executeSelectionSet` 里 `results["name"] = null`（[:307](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L307)）**无条件赋值**，不判断字段是否 NonNull，不抛出 → `Item` 对象成了 `{ name: null }`。
4. 回到列表分支：`completeValueCatchingError(itemType=Item!, ...)` 收到的是**正常返回的 `{name:null}`**（没有异常），于是 NonNull(Item) 校验通过（对象非 null），`completed.push({name:null})`（[:238](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L232-L242)）。冒泡链在第 1 步就断了。

### 6.4 另一条路径：resolver **返回** null（非抛错）——暴露第二个 bug
探针（`name` resolver 直接 `return null`）实测：
```json
{ "data": { "items": [ {"name":"ok0"}, null, {"name":"ok2"} ],
  "errors": [ {"message":"Cannot return null for non-nullable field Item.name","path":["items",1,"name"]},
              {"message":"Cannot return null for non-nullable field Item.name","path":["items",1,"name"]} ] }
```
问题有二：
- **重复错误（本轮已修正归因）**：重复**不是**来自 `executeField` 的 catch 再 push。因为 [executor.js:176](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L176) 是 `return completeValueCatchingError(...)` 而**非 `return await`**，补全阶段抛出的异常根本不会进入 `executeField` 的 catch（[:177-185](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L177-L185)）。真正机制是：`completeValueCatchingError` 在**每一个它经过的栈帧**都 push 一次同一个错误对象（[:193](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L193)），并因 NonNull `throw error`（[:202](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L202)）继续上抛。于是 `name`（`String!`）栈帧 push 第 1 次并抛，`item`（`Item!`）栈帧再 catch 到同一对象 push 第 2 次并抛，直到遇到一个可空边界（列表分支 catch）才停。**重复次数 = 错误穿过的 NonNull 栈帧数**。实测非列表场景（`obj: Thing`（可空）/ `name: String!` 返回 null）同样得到 2 条重复错误、`data:{obj:null}`，佐证该机制；顶层 `obj: String!` 返回 null 则 2 条重复错误、`data:null`。
- **冒泡半对半错**：这条路径下 `items[1]` 确实变成了 null（NonNull item 栈帧再抛后被列表 catch 接住），但列表分支的 catch 只是 `completed.push(null)`（[:239-241](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L239-L241)）——它把 null 塞进一个**元素类型为 `Item!` 的列表**，本应继续把整个列表置 null 并向上冒泡，却在此截停。所以 `data` 仍是 `{items:[...,null,...]}` 而非 `null`。

### 6.5 缺陷定位汇总
| 分支 | 位置 | 错误行为 | 规范行为 |
|------|------|----------|----------|
| resolver 抛错 | [executor.js:186](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L186) | 无脑 `return null`，不看 NonNull | 若字段 NonNull 应抛出，触发父级置 null |
| 字段结果写入 | [executor.js:307](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L302-L308) | 无条件 `results[name]=null` | NonNull 字段为 null 时应使整个对象为 null 并冒泡 |
| 列表元素兜底 | [executor.js:239-241](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L239-L241) | `push(null)` 截停冒泡 | NonNull 元素类型时应让整个列表变 null 并向上抛 |
| 重复入队 | [:188-205](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L188-L206) | `completeValueCatchingError` 每经过一个 NonNull 栈帧就 push 同一错误再上抛（非 [:184](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L184) 二次 push；[:176](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L176) 未 await，catch 收不到补全异常） | 每个字段错误只应出现一次 |

---

## 7. 风险排序：directive 时机 / nullable 传播 / 并发 resolver / DataLoader 批次 / 错误顺序如何相互影响

**R1（最高）— NonNull 冒泡断裂 + 错误重复**（§6）。这是正确性核心缺陷，污染 `data` 结构与 `errors`。它与 directive 交织：一旦把 `Post.author` 或任何带 `@auth` 的字段改成 NonNull，鉴权失败（当前靠 §5 的可空兜底）将走进这条断裂路径，产生非法响应。

**R2 — directive 时机 + 错误分类**。`applyFieldDirectives` 在 resolve 前跑（时机正确），但 `authHooks` 抛裸 Error → 被降级成 `INTERNAL_SERVER_ERROR`（§5）。与 R1 叠加：NonNull 字段上的 auth 失败会既丢 code、又触发冒泡 bug。此外 `applyFieldDirectivesAfter` 的 after 钩子若抛错也走同一 catch，同样受 R1 影响。

**R3 — 并发 resolver 的错误顺序不确定**。`executeSelectionSet` 用 `Promise.all` 并发所有兄弟字段（[:305-312](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L302-L312)），错误按 **resolver 完成先后** push，而非 path/字段声明顺序 → `errors` 数组顺序不可复现。与 R1 叠加会放大：多个字段同时违约时，输出顺序随机，测试难以稳定断言。

**R4 — 列表元素串行化，抵消 DataLoader 批处理**。`completeValue` 的列表分支是 `for` + `await`（[:232-242](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L232-L242)）——**逐个元素串行 await**。这意味着 `users` 列表里每个 `user.posts` 的 `postsByAuthor.load` 调用落在不同的 microtask tick，DataLoader 无法把它们并进同一批。`batched_calls` 指标因此偏低（实测 `post.author` 场景为 0）。这是性能/批处理缺陷，且与 R3 相互作用：改成并发后错误顺序问题会更突出。

**R5（最低，记录用）— 未验证的头部鉴权 + SDL 路径丢 directive**。`context.user.role` 取自请求头无校验（[index.js:213](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L213)）；`buildSchema` 不拷贝 directive（[schema.js:659](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/schema.js#L659) 段）。非 executor 本体，但会让「把 schema 迁到 SDL」或「以为鉴权安全」的后续改动踩坑。

**相互影响总结**：R1 是地基；R2 让鉴权错误在 R1 的断裂路径上暴露；R3/R4 是并发模型的一体两面（当前「伪并发」——兄弟并发、列表串行），修 R1 时会改动同一批函数（`executeField` catch、列表分支、`executeSelectionSet` 写入），因此必须一起设计，避免反复。

---

## 8. 分阶段最小修复顺序（每步含应新增的测试）

> 原则：先补测试暴露红，再改最小分支，避免一次性大改。以下顺序保证每步可独立提交、可回归。

**Phase 1 — 先加「红」测试锁定行为（不改业务代码）**
- 新增：`[Item!]!` 列表中某元素 NonNull 子字段 **抛错** → 断言 `data===null`、`errors.length===1`、`path===["items",1,"name"]`。
- 新增：同结构但 resolver **返回 null** → 断言 **无重复错误**、`data===null`。
- 目的：把 §6 的两条路径固化成红灯，作为后续验收基线。

**Phase 2 — 修 NonNull 冒泡（R1）**
- 改 `executeField` catch（[:178-186](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L186)）：捕获 resolver/钩子异常并 push 错误后，**若 `fieldDef.type` 是 NonNull 则重新抛出**（交由 `completeValueCatchingError`/上层冒泡），否则才 return null。
- 改列表分支（[:232-242](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L232-L242)）：当 `itemType` 是 NonNull 且元素补全抛出时，**不要 `push(null)`**，而是让整个列表 completeValue 抛出（使父级按 NonNull 规则冒泡）。
- 改 `executeSelectionSet` 结果写入（[:302-313](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L302-L313)）：NonNull 字段得到 null 时应使该对象整体为 null 并向上传播，而非静默写 null。
- 去重：让错误只在 `completeValueCatchingError`（[:192-206](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L192-L206)）**或** `executeField` catch 之一 push，避免 §6.4 的双份。
- 测试：Phase 1 的两条转绿；补一条 `[Item]`（可空列表）中元素抛错 → 断言该元素为 null、其余保留、根不为 null（验证冒泡「不过度」）。

**Phase 3 — 修 directive 错误语义（R2）**
- 给 `authHooks`（[directives.js:249-262](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L249-L262)）的抛错带上 `extensions.code`（如 `UNAUTHENTICATED`/`FORBIDDEN`），并确保 `executeField` catch 保留传入的 `error.extensions`（[:182](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L182) 已支持透传，钩子补 extensions 即可）。
- 测试：升级现有两条 `@auth` 断言——除 message 外，**断言 `extensions.code` 为鉴权码而非 `INTERNAL_SERVER_ERROR`**；新增一条 `author` 为 NonNull 时鉴权失败 → 结合 Phase 2 断言正确冒泡到 `data.post===null`。

**Phase 4 — 并发与批处理（R3+R4）**
- 把列表分支从串行 `for-await` 改成对元素 `map` 后 `Promise.all`（并发补全），使 DataLoader 能在同一 tick 聚合 `load`。
- 输出前对 `exeContext.errors` 按 `path` 稳定排序（或在收集时保序），消除完成顺序抖动。
- 测试：新增「`users { posts { title } }` → `metrics.batched_calls` > 0（批处理生效）」；新增「多字段并发同时报错 → errors 顺序确定（按 path）」。

**Phase 5（可选，非 executor）— R5**
- 记录/整改请求头鉴权与 `buildSchema` 丢 directive 问题；若计划迁 SDL，需在 `buildSchema` field config 里拷贝 `field.directives`。此步不阻塞前四阶段。

---

## 9. 结论索引（便于跳转）

- 调用链主线：`execute`[:398](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L398) → `executeSelectionSet`[:285](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L285) → `executeField`[:135](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L135) → `completeValue`[:209](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L209)。
- 两个 `@auth` 用例当前**均通过**（27/27），根因分析见 §5，最小错误分支为 [executor.js:178-186](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L186) 的错误降级。
- 真正待修核心缺陷：NonNull 冒泡断裂 + 错误重复（§6，§6.4 归因已于 §10.2【修正 1】更正），落点在 [:186](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L186)、[:188-206](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L188-L206)、[:239-241](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L239-L241)、[:302-313](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L302-L313)。
- 第 2 轮复核见 §10（逐项复核表 §10.3、修复边界 §10.4）。
- 修复顺序：Phase 1 加红测 → Phase 2 修冒泡 → Phase 3 修 directive 语义 → Phase 4 并发/批处理/错误排序。

---

## 10. 根因复核与最小修复边界（第 2 轮证据核验）

> 本章为独立复核：重跑测试 + 直接 HTTP 请求 + 4 个 `execute()` 探针，沿 parser → schema → directive → executor 真实路径逐步验证上一轮结论。凡与上一轮不一致处，以本轮实测为准并显式标注「修正」。所有验证均**未新增/删除/改写任何测试或业务代码**。

### 10.1 复核所用证据（本轮实测）

| 证据 | 命令/方式 | 结果 |
|------|-----------|------|
| 无服务器跑套件 | `node test/newFeatures.test.js`（未起 server） | **18 passed, 9 failed**；9 条全部是 `ECONNREFUSED`（HTTP 集成测试），含两个 `@auth` |
| 有服务器跑套件 | 先 `node src/index.js` 再跑套件 | **27 passed, 0 failed**，两个 `@auth` 均 ✅ |
| `@auth` 未授权 | `curl` 无 `x-user-role` | `data.post.author=null` + `Unauthorized`（`code:INTERNAL_SERVER_ERROR`，`path:["post","author"]`） |
| `@auth` admin | `curl -H 'x-user-role: admin'` | `data.post.author={name:"Alice"}`，无 errors |
| NonNull 抛错（列表） | 探针 `[Item!]!`/`name:String!` 抛错 | `data.items[1]={name:null}`，**1** 条错误 |
| NonNull 返 null（列表） | 探针同结构 resolver 返回 null | `data.items=[..,null,..]`，**2** 条重复错误 |
| NonNull 返 null（非列表） | 探针 `obj:Thing`(可空)/`name:String!` 返回 null | `data.obj=null`，**2** 条重复错误 |
| NonNull 返 null（顶层） | 探针 `obj:String!` 返回 null | `data=null`，**2** 条重复错误 |

### 10.2 上一轮结论的核验结果

- **两个 `@auth` 用例是绿是红？** 复核确认：**在服务器运行时为绿（27/27）**。上一轮结论成立。补充精确化：这两个用例是 HTTP 集成测试（[test:12-44](file:///Users/huwenjie/项目/gsb/gsb-00380/test/newFeatures.test.js#L12-L44) 的 `graphqlRequest` 打 `localhost:4000`），**若不先起服务器会因 `ECONNREFUSED` 失败**——这解释了「红/绿」表面矛盾：红是环境（无 server）导致，不是断言逻辑失败。用户口中的「红测」在有 server 时并不成立。
- **字段级 directive 在哪个阶段执行？** 复核确认：在 `executeField` 内、resolver **之前**由 `applyFieldDirectives` 执行（[executor.js:154-162](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L154-L162) → [directives.js:162-187](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L162-L187)），`auth` 的 `before` 钩子在此抛错。上一轮结论成立。
- **错误对象怎样进入结果？** 复核确认：`GraphQLError` 先 push 进 `exeContext.errors`（构造于 [:26](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L26)），最后在 [:502-508](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L502-L508) 映射成 `{message,path,extensions}`。上一轮结论成立。
- **`errors.path` 在哪一层形成？** 复核确认：对象字段在 `executeSelectionSet` 的 [:303](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L303) `[...path, responseName]`，列表元素在 `completeValue` 的 [:233](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L233) `[...path, i]`。探针实测 `path:["items",1,"name"]`、`["post","author"]` 均吻合。上一轮结论成立。
- **NonNull 子字段失败后 null 应冒泡到哪个父级？** 复核确认规范期望（§6.1）与当前实现（§6.2-6.4）不符：`[Item!]!` 场景应冒泡到根 `data:null`，实测停在叶子。上一轮结论成立。
- **【修正 1】重复错误的归因**：上一轮 §6.4/§6.5 写「第二次 push 来自 `executeField` catch [:184](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L184)」。**本轮修正为错误**：[:176](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L176) 是 `return completeValueCatchingError(...)` **未 `await`**，补全异常不会进 `executeField` 的 catch。真正机制是 `completeValueCatchingError` 每穿过一个 NonNull 栈帧就在 [:193](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L193) 重复 push 同一对象再 [:202](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L202) 上抛，**重复条数 = 穿过的 NonNull 栈帧数**（探针：单层 NonNull 也得 2 条，因 `name:String!` 自身 + 抽象/对象/顶层再抛叠加）。§6.4、§6.5 表格已同步修正。
- **【修正 2】重复非 NonNull 列表独有**：上一轮把「重复错误」主要挂在列表场景。本轮探针证明**非列表**（`obj:Thing`/`name:String!` 返回 null）与**顶层**（`obj:String!`）同样产生 2 条重复 → 归因收敛到 `completeValueCatchingError` 的「push-then-rethrow」通用缺陷，与是否列表无关。

### 10.3 逐项复核表（场景 / 入口 / 实际分支 / 当前结果 / 规范期望 / 根因归属 / 最小修复位置）

| # | 场景 | 入口 | 实际走到的分支 | 当前结果（实测） | 规范期望 | 根因归属 | 最小修复位置 |
|---|------|------|----------------|------------------|----------|----------|--------------|
| S1 | `@auth` 未授权（`author` 可空） | `executeField("author")`[:135](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L135) | `applyFieldDirectives` 前置钩子抛 → `executeField` catch [:177-185](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L177-L185) → `return null` | `author:null` + 1 条 `code:INTERNAL_SERVER_ERROR` | 鉴权错误，应带 `FORBIDDEN`/`UNAUTHENTICATED` | directive 层抛裸 `Error` 无 extensions（[directives.js:255/259](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L254-L260)）→ executor 默认降级 [:181](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L181) | 给 `authHooks` 抛错补 `extensions.code`（[directives.js:249-262](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L249-L262)）；executor 已透传 `error.extensions`[:181](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L181) 无需改 |
| S2 | `@auth` admin 授权 | 同上 | 钩子 `role==='admin'` 不抛 → resolver 正常 | `author:{name}`，无错误 | 通过 | 无缺陷（仅 `===` 不支持多角色，属增强） | 不修（超出本轮边界） |
| S3 | `[Item!]!` 第 2 元素 `name:String!` **抛错** | 叶子 `executeField("name")`[:135](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L135) | resolver 抛 → `executeField` catch → `return null`（**不经 `completeValue` 的 NonNull 检查**） | `items[1]={name:null}`，冒泡 0 层，1 条错误 | `data:null`（冒泡到根），1 条错误 | `executeField` catch [:184](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L184) 无脑 `return null`，不看 `fieldDef.type` 是否 NonNull | [:177-185](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L177-L185)：catch 内若 `fieldDef.type instanceof GraphQLNonNull` 则 rethrow 而非 return null |
| S4 | `[Item!]!` 第 2 元素 `name:String!` **返回 null** | `completeValue` NonNull 分支 [:210-218](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L210-L218) | 抛 GraphQLError → `completeValueCatchingError` push+rethrow[:193/:202](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L193-L202) → item 栈帧再 push → 列表 catch `push(null)`[:239-241](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L239-L241) | `items=[..,null,..]`，2 条重复错误 | `data:null`，1 条错误 | (a) 列表 catch 截停冒泡；(b) `completeValueCatchingError` 逐帧重复 push | (a) [:239-241](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L239-L241)：`itemType` 为 NonNull 时不 `push(null)` 而是 rethrow；(b) [:188-205](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L188-L206)：仅在 error 首次产生处 push（或用标记去重） |
| S5 | 非列表 `obj:Thing`(可空)/`name:String!` 返回 null | `completeValue` NonNull 分支 [:210-218](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L210-L218) | `name` 帧 push+throw → `obj` 帧（可空）catch 再 push 后 `return null`[:204](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L204) | `obj:null`，2 条重复错误 | `obj:null`，1 条错误 | `completeValueCatchingError` 逐帧重复 push [:193](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L193) | [:188-205](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L188-L206) 去重（同 S4-b） |
| S6 | 顶层 `obj:String!` 返回 null | `completeValue` NonNull 分支 | `obj` 帧 push+throw → `execute` 顶层 catch `unshift`[:492-497](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L492-L499) 再入队 | `data:null`，2 条重复错误 | `data:null`，1 条错误 | 同 S5：push（[:193](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L193)）+ 顶层再 unshift（[:494](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L494)） | [:188-205](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L188-L206) 去重 + 顶层 catch [:492-497](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L492-L499) 不再对已入队错误重复 unshift |
| S7 | 兄弟字段并发错误顺序 | `executeSelectionSet` `Promise.all`[:302-312](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L302-L312) | 按 resolver 完成先后 push | `errors` 顺序不确定 | 建议按 path 稳定顺序 | 并发下无排序 | 输出前对 `exeContext.errors` 按 path 稳定排序（[:502-508](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L502-L508)），**不改** `Promise.all` 语义 |
| S8 | 列表元素串行 await 抵消 DataLoader | `completeValue` 列表分支 `for`+`await`[:232-242](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L232-L242) | 逐元素串行补全 | 跨元素 load 不同 tick，批处理弱 | 元素级并发以聚合 load | 列表分支串行化 | [:232-242](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L232-L242) 改 `map`+`Promise.all`（属 R4，非本轮必修） |

### 10.4 明确不应改动的 parser / schema 行为（修复边界）

以下行为经复核**正确或与本缺陷无关**，修复 executor 时**不得触碰**，否则会引入回归：

1. **parser 不识别 `@auth` 语义**——正确。`@auth` 不在 query 文本里，parser 只产 AST；directive 语义归 executor/directives 层。不要在 parser 里加 directive 处理。
2. **`shouldIncludeNode` 的 `@skip/@include`**（[executor.js:77-96](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L77-L96)）——正确且被 [test:488-525](file:///Users/huwenjie/项目/gsb/gsb-00380/test/newFeatures.test.js#L488-L525) 覆盖。修 NonNull 冒泡时不要改字段收集逻辑。
3. **`path` 拼接点**（[:303](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L303)、[:233](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L233)）——正确，探针 path 全部吻合。修冒泡时保持 path 拼接不变。
4. **schema 里手写的 `fieldDef.directives` AST**（[schema/index.js:37-93](file:///Users/huwenjie/项目/gsb/gsb-00380/src/schema/index.js#L37-L93)）——是当前 directive 生效的唯一来源，**不要删改**。特别是 `Post.author` 的可空性（`UserType` 非 NonNull，[schema/index.js:82](file:///Users/huwenjie/项目/gsb/gsb-00380/src/schema/index.js#L82)）：它正是 S1 测试为绿的前提，改成 NonNull 会牵连 S3/S4 冒泡缺陷，本轮修复边界内**不应改 schema 类型**。
5. **`buildSchema` 不拷贝 directive**（[schema.js:659](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/schema.js#L659) 段）——虽是隐患（R5），但**当前 served schema 不走该路径**（[schema/index.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/schema/index.js) 程序化构建），故本轮修 executor 时不要动 `buildSchema`，以免扩大改动面。
6. **`getVariableValues`/`coerceValue` 变量强转**（[values.js:276-346](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/values.js#L276-L346)）——与 NonNull 冒泡缺陷无关，属服务器/values 层，不在本轮修复边界。

### 10.5 最小修复边界小结

所有需要改的代码**集中在 `executor.js` 的 3 个函数** + directives 的 1 个钩子：
- `executeField` catch [:177-185](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L177-L185)（S3：NonNull 时 rethrow 而非 return null）；
- `completeValueCatchingError` [:188-206](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L188-L206)（S4b/S5/S6：去重 push）；
- `completeValue` 列表分支 [:232-242](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L232-L242)（S4a：NonNull 元素不 `push(null)` 而 rethrow）；
- `authHooks` [directives.js:249-262](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L249-L262)（S1：补 `extensions.code`）。

`executeSelectionSet` 写入点 [:302-313](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L302-L313) 与顶层 catch [:492-499](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L492-L499) 为次要配合点（对象级冒泡、错误排序/去重）。parser 与 schema **零改动**。

---

## 11. 并发执行与 DataLoader 风险矩阵（第 3 轮证据核验）

> 本章沿用前两轮确认的术语（`exeContext.errors` 收集数组、`path` 拼接层、`completeValueCatchingError` 逐帧 push+rethrow、列表分支 catch 截停冒泡）。所有结论均由 `execute()`/`DataLoader` 探针实测得出，**未改动任何业务/测试代码**。本章新增一个前两轮未发现的重大缺陷（§11.2 D0）。

### 11.1 并发与 DataLoader 的真实语义（实测确认）

**Q1 — 同一 selection set 多个 resolver 串行还是并行启动？**
**并行启动。** `executeSelectionSet` 先在 `for` 循环里为每个字段同步调用 `executeField(...)` 并收集 promise（[executor.js:302-310](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L302-L310)），再 `await Promise.all(promises)`（[:312](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L312)）。探针 trace：`start:a | start:b | end:b | end:a` —— 两个 resolver 在任一 `end` 之前都已 `start`，证明**兄弟字段是并发启动的**（`executeField` 是 async，`await resolveFn` 在 [:164](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L164) 处让出，控制权回到循环启动下一个）。

**Q2 — Promise 完成顺序是否影响 `errors` 数组顺序？**
**是，完全由完成顺序决定。** 错误在各 `executeField` 的 catch（[:183](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L183)）或 `completeValueCatchingError`（[:193](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L193)）里**按解决先后** push 进同一个 `exeContext.errors`。探针：`a(slow,fail) b(fast,fail)` → `errors: err_b, err_a`；反向 `a(fast,fail) b(slow,fail)` → `errors: err_a, err_b`。**同时 `data` 的键顺序也随完成顺序变化**（`{"b":null,"a":null}` vs `{"a":null,"b":null}`），因为 `results[responseName]=result` 在 `.then` 回调里赋值（[:306-308](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L306-L308)）。规范建议 `errors`/`data` 有稳定顺序 → 当前实现**不可复现**（对应 §7-R3、§10.3-S7）。

**Q3 — 列表元素失败是否污染无关 sibling？**
**不会污染 sibling 字段，但会因冒泡缺陷污染同列表其它元素的父级（见 §6）。** 对可空列表 `[Item]`/`Item.name:String`，探针实测第 2 项抛错 → `data: {items:[{name:"ok0"},{name:null},{name:"ok2"}]}`，仅 1 条 `path:["items",1,"name"]` 错误，元素 0/2 不受影响，兄弟字段隔离正确。**但**这只是因为该场景全可空；一旦是 `[Item!]!`（§6/§10.3-S3/S4），冒泡缺陷会让本应变 null 的范围算错——那是 nullable 传播 bug，不是 sibling 隔离 bug，两者需区分。

**Q4 — DataLoader 队列/缓存/批次是否严格限定在单次请求内？**
**设计上是（每请求新建实例），但当前服务器路径下 DataLoader 根本没被使用（见 §11.2 D0）。** 就 `DataLoader` 类本身实测：
- **批次**：`load` 在首次调用时建 `this._batch` 并用 `Promise.resolve().then(dispatch)` 排到 microtask（[dataloader.js:21-37](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L21-L37)）；`_dispatchBatch` 置 `this._batch=null`（[:83](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L83)）→ 批次是**实例级、一次性**的。
- **缓存**：`this._cache = new Map()`（[:5](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L5)）为实例私有，且**缓存的是 promise**（含 rejected promise，[:39-41/:65-74](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L39-L74)）。探针：同 loader 对失败 key `load('x')` 两次 → `batchCalls=1`，第 2 次直接复用 cached rejected promise（**失败会被缓存到实例销毁**）。
- **隔离**：两个独立实例对同 key 各触发一次批次（`callsA=1, callsB=1`），无跨实例共享。
- **每请求边界**：`createLoaders()` 意在每请求调用一次（[index.js:206](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L206)），故实例随请求创建/丢弃 → 若接线正确，队列/缓存/批次严格限定在单请求内。**但接线是坏的（D0）。**

**批处理有效性（即便接线正确也存在的 R4）**：用受控 loader 跑 `{ posts { author { name } } }`，实测批次分发 **2 次**、key 分组 `[["1"],["2"]]` 而非一次 `["1","2","1"]`。原因是 `completeValue` 列表分支**逐元素 `await`**（[executor.js:232-242](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L232-L242)）：元素 0 的 `author` resolver 及其 `.load()` 完成、microtask 队列排空后，才轮到元素 1，两者落在不同 tick，无法并进同一批（对应 §7-R4）。

### 11.2 D0（本轮新发现，最高优先级）：DataLoader 在服务器路径下从未启用

`createLoaders()` 的 `return` 是 `{ user, post, postsByAuthor, metrics }`（[loaders.js:41-47](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/loaders.js#L41-L47)），**没有 `loaders` 键**。而服务器解构写的是 `const { loaders, metrics } = createLoaders()`（[index.js:206](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L206)）→ `loaders` 恒为 **`undefined`**。随后 `contextValue.loaders = undefined`（[index.js:209-214](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L209-L214)）。

后果，逐条实测确认：
- resolver 里 `if (context.loaders && context.loaders.user)`（[schema/index.js:88](file:///Users/huwenjie/项目/gsb/gsb-00380/src/schema/index.js#L88)）与 `context.loaders && context.loaders.postsByAuthor`（[schema/index.js:49](file:///Users/huwenjie/项目/gsb/gsb-00380/src/schema/index.js#L49)）**恒为假** → 一律走 `store.getUser(...)`/`store.getPostsByAuthor(...)` 直连分支。DataLoader **完全是死代码**。
- `metrics` 对象拿到了（解构第 2 项键名恰好匹配），但因批次函数从不执行，`recordBatch` 从不调用 → `batched_calls` 恒为 0、`saved_queries` 恒为 0。实测 `{ posts { title author { name } } }`（admin）返回 `metrics: {batched_calls:0, saved_queries:0}` 且结果正确——**正确纯粹来自直连 store，与 DataLoader 无关**。
- 这解释了为何 [test:451-475](file:///Users/huwenjie/项目/gsb/gsb-00380/test/newFeatures.test.js#L451-L475)「HTTP: returns metrics」能过：它只断言 `batched_calls`/`saved_queries` 是 number 且 `>=0`，0 满足；[test:118-143](file:///Users/huwenjie/项目/gsb/gsb-00380/test/newFeatures.test.js#L118-L143) 的 DataLoader 批处理测试则是**直接 new DataLoader**、绕过服务器接线，故也过。两者都无法暴露 D0。
- **修复边界**：D0 属服务器接线 bug，最小修复在 [index.js:206](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L206)（改解构为 `const loaders = createLoaders(); const metrics = loaders.metrics;` 或让 `createLoaders` 返回 `{ loaders, metrics }`）。**不改 executor、不改 DataLoader、不改 schema、不改测试。** 注意：修好 D0 后，R4（列表串行化致批次碎裂）才会真正显现，需连带评估。

### 11.3 四场景手工推演 × 当前实现对照

术语：**启动时序**=兄弟并发/列表串行的实际调用顺序；**冒泡边界**沿用 §6；**errors 顺序**=push 进 `exeContext.errors` 的先后。

---

**场景 A — 列表第二项失败**
查询 `{ items { name } }`，`items: [Item!]!`，`Item.name: String!`，第 2 项 resolver 抛错。

| 维度 | 规范期望 | 当前实现（实测/推演） |
|------|----------|----------------------|
| 调用时序 | 列表元素可并发或串行，元素 1 的 `name` 抛错 | 列表分支**串行** `await`（[:232-242](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L232-L242)）：元素 0→1→2 依次补全 |
| data | `null`（NonNull 元素→NonNull 列表→冒泡到根） | `{items:[{name:"ok0"},{name:null},{name:"ok2"}]}`（抛错走 `executeField` catch [:184](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L184) `return null`，冒泡 0 层，§10.3-S3） |
| errors.path | `["items",1,"name"]` | `["items",1,"name"]` ✅（path 层正确，§10.2） |
| 错误顺序 | 单条 | 单条（抛错路径不重复；返回 null 路径才重复，§6.4） |
| 批次边界 | 不涉及 | 不涉及 |

对照结论：path 正确，**冒泡范围完全错误**（根因 S3）。

---

**场景 B — 两个 sibling 以相反顺序失败**
查询 `{ a b }`，均为可空标量、均抛错，分别构造 a 快/b 慢 与 a 慢/b 快。

| 维度 | 规范期望 | 当前实现（实测） |
|------|----------|------------------|
| 调用时序 | a、b 并发启动 | 并发：trace `start:a \| start:b \| ...` ✅ |
| data | `{a:null,b:null}`（键序建议稳定） | 键序随完成序变：a快→`{"a":null,"b":null}`；b快→`{"b":null,"a":null}` ⚠ |
| errors.path | `["a"]`、`["b"]` | path 正确，但**顺序随完成序**：b 先完成→`err_b, err_a`；a 先→`err_a, err_b` ⚠ |
| 错误顺序 | 建议稳定（按 path/声明序） | **不可复现**，由 Promise 完成顺序决定（§7-R3、S7） |
| 批次边界 | 不涉及 | 不涉及 |

对照结论：sibling 隔离正确（互不污染），但 `errors`/`data` **顺序不确定**。最小修复：输出前对 `exeContext.errors` 按 path 稳定排序（[:502-508](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L502-L508)），不动 `Promise.all` 语义。

---

**场景 C — DataLoader 局部失败**
`loader.load('a'/'bad'/'c')`，批次函数对 `'bad'` 返回 `Error` 实例、其余返回值。

| 维度 | 规范期望 | 当前实现（实测） |
|------|----------|------------------|
| 调用时序 | 同 tick 内 3 次 load 合批 | 合批：一次 `_dispatchBatch`，keys=`['a','bad','c']` |
| 单键结果 | 仅 `'bad'` reject，`'a'/'c'` resolve | ✅ `_dispatchBatch` 逐项判 `value instanceof Error` 决定 reject/resolve（[dataloader.js:107-115](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L107-L115)）：`ok:val_a \| rej:load_fail_bad \| ok:val_c` |
| 整批抛错对比 | 若 batchFn 整体 throw，全部 reject | ✅ catch 中 `for callbacks reject(error)`（[:116-120](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L116-L120)）：`rej:batch_exploded \| rej:batch_exploded` |
| 缓存生命周期 | 失败 key 的 rejected promise 被缓存到实例销毁 | ✅ 同 loader 重复 load 失败 key → `batchCalls=1`，复用 cached rejected promise |
| 进入 executor 后 | reject 传播为字段错误、按字段 nullability 冒泡 | 若接线正确：reject 冒泡到该字段的 `executeField` catch，与场景 A/S3 同缺陷；**但因 D0，服务器路径根本不经 loader** |

对照结论：`DataLoader` 类的局部失败语义**正确且健壮**；但 rejected-promise 被缓存意味着同请求内对同一失败 key 的后续访问都拿到同一错误（预期行为，需知悉）。真正问题是 D0 使其在服务器上不生效。

---

**场景 D — `@auth` 拒绝与 loader 同时出现**
查询 `{ posts { title author { name } } }`，无 `x-user-role`（`context.user=null`），`author` 带 `@auth(role:"admin")` 且其 resolver 走 loader。

| 维度 | 规范期望 | 当前实现（实测） |
|------|----------|------------------|
| 调用时序 | 每个 post 的 `author` 触发前置 `@auth` 钩子 | 列表串行：posts[0].author→[1]→[2]，各自 `applyFieldDirectives` 前置钩子（resolve 前，[executor.js:154-162](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L154-L162)）抛 `Unauthorized` |
| loader 是否被调用 | 钩子先抛→resolver 不应执行→loader 不应 load | 钩子在 [:154](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L154) 先于 [:164](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L164) resolve 抛出 → **resolver 不执行、loader 不 load** ✅（且 D0 下本就没有 loader） |
| data | `author` 可空 → 每个 post 保留、`author:null` | `{posts:[{author:null,title:...}×3]}` ✅（依赖 author 可空，§5/S1） |
| errors.path | `["posts",0,"author"]`…`["posts",2,"author"]` | 三条，path 正确 ✅ |
| 错误 code | 应为鉴权码 | 全部 `INTERNAL_SERVER_ERROR` ⚠（裸 Error 降级，§10.3-S1） |
| 错误顺序 | 建议稳定 | 因列表**串行**，恰好呈 0,1,2 顺序——但这是串行副作用，非有意排序；改成并发后即回到 S7 不确定 |
| 批次边界 | 若 author 允许，应合批一次 | 即使授权，因列表串行只会碎成多批（R4）；且 D0 下 metrics 恒 0 |

对照结论：`@auth` 与 loader 的**时机正确**（钩子先于 resolver，拒绝时不触发 loader）；缺陷是 error code 降级（S1）+ 顺序稳定性是串行的偶然产物（S7）+ D0 使 loader/metrics 名存实亡。

### 11.4 风险矩阵汇总

| ID | 缺陷 | 触发条件 | data 影响 | errors 影响 | 批次影响 | 归属 | 最小修复位置 | 与既有风险关系 |
|----|------|----------|-----------|-------------|----------|------|--------------|----------------|
| D0 | DataLoader 从未启用 | 任意走 loader 的字段 | 无（直连 store 仍对） | 无 | `batched_calls`/`saved_queries` 恒 0 | 服务器接线 | [index.js:206](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L206) 解构键名 | 修好后 R4 才显现 |
| C1 | errors/data 顺序不确定 | 多 sibling 并发且≥1 失败 | 键序抖动 | 顺序抖动 | — | executor 并发模型 | 输出前按 path 排序 [:502-508](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L502-L508) | =§7-R3/S7 |
| C2 | NonNull 冒泡断裂（抛错/返 null） | NonNull 字段/元素失败 | 冒泡范围错 | 抛错单条/返 null 重复 | — | executor | S3/S4（§10.5） | =§6/R1 |
| C3 | 列表串行化 | 列表内子字段走 loader | — | — | 批次碎裂成 N 批 | executor 列表分支 | [:232-242](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L232-L242) 改并发 | =§7-R4；依赖 D0 先修 |
| C4 | 鉴权错误 code 降级 | `@auth` 拒绝 | — | code=500 而非鉴权码 | — | directive 钩子 | [directives.js:249-262](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L249-L262) | =§10.3-S1 |

**修复顺序建议（并发/loader 维度，衔接 §8）**：先修 **D0**（否则 loader 相关一切分析都停留在纸面）→ 再修 **C2**（正确性地基，§6）→ 再修 **C1**（错误/数据顺序稳定，为并发化铺路）→ 最后 **C3**（列表并发化以恢复批处理，此时 C1 的排序修复正好兜住并发带来的顺序抖动）。C4 可独立于并发维度随时进行。**parser、schema、DataLoader 类本身与所有测试均零改动。**

