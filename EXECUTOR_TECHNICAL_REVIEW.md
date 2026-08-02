# Executor 深度技术审查：`src/graphql/executor.js`

> 审查对象：`src/graphql/executor.js`（含协作文件 `directives.js`、`values.js`、`dataloader.js`、`loaders.js`、`src/index.js`、`src/schema/index.js`）
> 方法：静态逐行审查 + 实证复现（启动服务器跑 `test/newFeatures.test.js`、curl 手动请求、用临时脚本直接调用 `execute()` 构造 non-null 场景）
> 结论先行：**当前 27/27 测试全绿（含两个 @auth 用例），但 executor 的 null 冒泡（null bubbling）在两条不同的代码路径上分别以两种方式被破坏；列表逐项串行 await 使 DataLoader 完全失去批处理意义。** 测试全绿是因为断言太弱，恰好绕开了所有坏分支。

---

## 1. 架构与职责概览

| 模块 | 职责 | 关键出口 |
|---|---|---|
| `parser.js` | 词法/语法分析，产出 AST（`Kind.Field`、`Kind.SelectionSet`、`Kind.OperationDefinition` 等）。**不做任何执行语义判断** | `parse(source) → document` |
| `schema.js` | 类型系统（`GraphQLObjectType/NonNull/List/...`），`getFields()` 惰性求值并把字段名回填到 fieldDef（[schema.js:168-178](src/graphql/schema.js#L168-L178)），**原样保留字段上的 `directives` 数组**（这是 @auth 能被执行到的前提） | `schema.getType/getQueryType` |
| `directives.js` | 指令注册表 + before/after 钩子。**只负责"在resolver前后运行钩子"，不理解 null 传播** | `applyFieldDirectives / applyFieldDirectivesAfter` |
| `values.js` | `valueFromAST`（AST→运行时值）、`getVariableValues`（变量 coerce）、`GraphQLError(message, path, extensions)` | `GraphQLError` |
| `executor.js` | **唯一对"字段收集、resolver 调用、值完成（completion）、null 冒泡、错误收集"负责的地方** | `execute() → { data, errors }` |
| `dataloader.js` / `loaders.js` | 批处理与 per-request loader 实例；**本身正确，但被 executor 的串行列表完成架空**（见 §6.4） | `load(key) → Promise` |

职责边界上最重要的一句话：**parser 和 schema 都不丢信息**（query 上的 `@skip/@include`、字段定义上的 `@auth/@cost/@cacheControl` 都能原样到达 executor）；所有执行期错误都发生在 executor 内部或其与 directives 的交界面上。

---

## 2. 完整调用链（从 selection set 到叶子字段）

以 `{ post(id:"1") { title author { name } } }` 为例：

```
execute()                                   executor.js:398
  ├─ 遍历 document.definitions，选出 operation，收集 fragments      :404-420
  ├─ collectUsedVariables + 声明校验（未声明变量 → 直接返回，不执行） :429-455
  ├─ new ExecutionContext({...})  ← errors=[] 在这里创建            :457, :26
  ├─ rootType = schema.getQueryType()                               :468-474
  └─ executeSelectionSet(exeContext, Query, rootValue, [operation], path=[])   :485
       ├─ 合并 fieldNodes 的 selectionSet（根调用传入的是 [operation]）          :286-294
       ├─ collectFields(...)                                         :297 → :32-75
       │    ├─ Field：shouldIncludeNode 判定 @skip/@include          :36 → :77-96
       │    │        （valueFromAST 取 if 参数，变量来自 exeContext.variableValues）
       │    ├─ FragmentSpread：visitedFragmentNames 去环 + doesFragmentTypeApply :44-61
       │    └─ InlineFragment：typeCondition 匹配                     :62-73
       │    产出 fields = { responseName → fieldNode[] }（alias 合并在这里发生 :39-43）
       ├─ for responseName in fields:
       │    fieldPath = [...path, responseName]   ← path 在这里生长    :303
       │    executeField(exeContext, Query, root, fieldNodes, fieldPath)       :305
       │    .then(result => results[responseName] = result)          :306-308
       └─ await Promise.all(promises)   ← 同层字段并发                :312

executeField()                              executor.js:135
  ├─ fieldDef = getFieldDef(...)（含 __schema/__type/__typename 特例）:138 → :316-345
  │    └─ 字段不存在 → push GRAPHQL_VALIDATION_FAILED，return null    :140-147
  ├─ info = buildResolveInfo(...)   ← fieldNodes:[]、operation:null :150 → :360-373
  ├─ args = getArgumentValues(...)                                   :151 → :113-133
  ├─ try {
  │    await applyFieldDirectives(...)      ← @auth before 钩子在 resolver 之前 :154-162
  │    let result = await resolveFn(source, args, contextValue, info)         :164
  │    result = await applyFieldDirectivesAfter(...)                          :166-175
  │    return completeValueCatchingError(...)   ← 注意：没有 await            :177  ★
  │  } catch (error) { push 错误；return null }                          :178-186 ★

completeValueCatchingError()                executor.js:189
  └─ try { return await completeValue(...) }
     catch { push 错误；if (returnType instanceof GraphQLNonNull) throw; return null } :190-206 ★

completeValue()                             executor.js:209
  ├─ NonNull：递归完成后 === null → throw "Cannot return null..."      :210-220
  ├─ null/undefined → return null                                    :222-224
  ├─ List：for 循环 **逐项 await** completeValueCatchingError(item)    :226-244 ★
  │         itemPath = [...path, i]                                   :233
  │         catch → completed.push(null)   ← 不论 item 是否 NonNull    :239-241 ★
  ├─ Scalar/Enum → serialize                                         :246-248
  ├─ Interface/Union → resolveAbstractType（resolveType 或 __typename）:250-260
  └─ ObjectType → executeSelectionSet（递归回到上一层）                :262-264
```

---

## 3. 关键数据流：errors / path / context / variables / null

```
                 ┌─────────────────────────── ExecutionContext ───────────────────────────┐
                 │ schema  fragments  rootValue  contextValue  variableValues  errors=[]  │
                 └───────┬───────────────────────────────────────────────────┬───────────┘
                         │                                                    │
   path 生长链            │                                                    │ errors 汇聚链
                         ▼                                                    ▼
 execute: path=[] ──► executeSelectionSet ──► fieldPath=[...path,name] ──► executeField ──► info.path
                         │                             │                        │
                         │                    list: itemPath=[...path,i]        ├─ resolver/hook throw（await 段）
                         │                             │                        │   → catch :178 → push → return null
                         ▼                             ▼                        │
                  collectFields（@skip/@include 消字段） ◄┘                        └─ completeValueCatchingError reject
                                                                                     （:177 无 await，catch 接不到）
                                                                                     → Promise.all reject → 冒泡到上层
                                                                                       completeValueCatchingError → 重复 push
```

### 3.1 errors：在哪里创建、传递、转换、丢失

- **创建**：`ExecutionContext.errors = []`（executor.js:26）。响应序列化在 execute() 末尾 :501-508（只保留 message/path/extensions）。
- **push 点共 4 处**：
  1. `getFieldDef` 失败（:141）— 字段不存在；
  2. `executeField` 的 catch（:184）— 捕获 **await 段**（directives before、resolver、directives after）抛出的任何错误；
  3. `completeValueCatchingError` 的 catch（:194/:196）— 捕获 completion 阶段错误；
  4. `execute()` 根 catch（:494/:496）— 用 **unshift** 插到队首。
- **丢失/转换问题**：
  - **重复记录**：一个 GraphQLError 每穿过一层 nullable 的 `completeValueCatchingError` 就被 `exeContext.errors.push(error)`（:194）再记一次（实证见 §5 Case B，同一错误出现两次）。
  - **extensions 降级**：resolver/hook 抛出的普通 `Error` 在 :182 被统一改写成 `{ code: 'INTERNAL_SERVER_ERROR' }` —— @auth 的 "Unauthorized" 也因此戴着 INTERNAL_SERVER_ERROR 的帽子出去（实证见 §4.3 curl 响应）。
  - **顺序不确定**：同层字段 `Promise.all` 并发（:312），错误按**完成先后**入队而非文档顺序；根 catch 却用 unshift 插队首，两种策略混用。

### 3.2 path：在哪里生长、在哪里是空的

- 生长点只有两处：`executeSelectionSet` 的 `[...path, responseName]`（:303）和 List 分支的 `[...path, i]`（:233）。
- resolver 抛错时 path 正确（实证：`["post","author"]`、`["items",1,"name"]` 都对）。
- path 为空的场景：`GraphQLError` 构造默认 `path || []`（values.js:14）；变量校验错误（:440）和 `graphql()` 语法错误（index.js:26）显式给 `[]`；`buildResolveInfo` 把 path 原样塞进 info（:366）。
- **info 偷工**：`buildResolveInfo` 固定 `fieldNodes: []`、`operation: null`（:363, :370）——stitching 的 `buildSelectionQuery(info, ...)` 依赖 `info.fieldNodes`，经过 executor 执行的字段拿到的 info 是残缺的。

### 3.3 context 与 variables

- `contextValue` 在 `src/index.js:209-214` 组装（`{ req, res, loaders, user }`，`user` 仅由 `x-user-role` 头构造），经 execute → ExecutionContext → `executeField` 同时传给 resolver（:164）和 directive 钩子（:160）。**链路完整，无丢失**。
- 但 `subscribe()`（graphql/index.js:133-140）自建 exeContext，**没有 directiveContext，contextValue 里也没有 user/loaders**——订阅事件的字段级 @auth 与 DataLoader 行为与 HTTP 路径不一致（本次两个红测不走订阅，但属于同一 executor 出口）。
- `variableValues`：HTTP 层已 `getVariableValues` coerce（src/index.js:164），executor 内只做"使用但未声明"校验（:435-444），之后 `@skip/@include`（:83/:90）、字段参数（:129）、指令参数（directives.js:122）各自调 `valueFromAST` 消费。**variables 本身不丢，但 `getArgumentValues` 对缺省值的分支 `if (argDef.defaultValue)`（:124）是真值判断，默认值为 `0`/`false`/`""` 时会被跳过**。

### 3.4 null：三种来源，两种命运

null 在 executor 里有三个来源：

1. resolver 正常返回 null → `completeValue` :222 返回 null（合法 null）；
2. resolver/hook **抛错** → `executeField` catch :185 返回 null（错误 null）；
3. completion 发现 NonNull 位置出现 null → `completeValue` :213 抛错，由 `completeValueCatchingError` 决定是"就地 null"还是"继续上抛"（:202-204）。

**规范语义**：错误 null 落在 NonNull 位置时，必须向上冒泡到最近的 nullable 边界，沿途把整个父值置 null。
**当前实现**：来源 2 永远不冒泡（被 :178 的 catch 直接吃掉返回 null，NonNull 检查根本没机会执行）；来源 3 会"冒泡"但靠的是 :177 `return` 没写 `await` 导致的 promise 穿透，每过一层 nullable 边界错误就被重复 push 一次。详见 §5 逐行推演。

---

## 4. 两个字段级 @auth 用例的逐步追踪

> 实测声明：在本 checkout 上启动 `node src/index.js` 后运行 `node test/newFeatures.test.js`，**27/27 全部通过**，包括 `Directives: @auth rejects unauthorized access`（newFeatures.test.js:527）与 `Directives: @auth allows access with correct role`（:548）。它们不是"当前红"的测试，而是**断言弱到恰好绕过所有坏分支**的测试。下面按调用链逐步追踪，指出每一步的最小错误分支。

### 4.1 用例一：`@auth rejects unauthorized access`（无 x-user-role 头）

查询：`{ post(id:"1") { title author { name } } }`。逐步：

1. **schema 职责**：`PostType.fields.author.directives = [{ name: 'auth', args: { role: 'admin' } }]`（src/schema/index.js:84-86），`getFields()` 原样返回 —— ✅ schema 不丢指令。
2. **parser 职责**：query AST 中 `author` 字段无 query 侧指令 —— ✅ parser 无关。
3. `executeField(Post, 'author')`（:135）：fieldDef 存在；`applyFieldDirectives`（:154）进入。
4. **directives 职责**：`applyFieldDirectives` 先扫 queryDirectives（空），再扫 fieldDirectives，找到 `auth`，`registry.getHooks('auth')` → `authHooks.before`（directives.js:250）执行：`context.user` 为 null（src/index.js:213 无头即 null）→ `throw new Error('Unauthorized: Authentication required')`（directives.js:255）—— ✅ 钩子在 resolver **之前**触发，时机正确；loader 不会发起（实证响应 `batched_calls: 0`，未授权没有浪费查询）。
5. **executor 职责 · 最小错误分支 #1**：抛错点在 `await applyFieldDirectives(...)`（:154），属于 await 段，被 :178 的 catch 捕获。这里 **executor 无法区分"鉴权失败"与"resolver 崩溃"**：`error.extensions` 为 undefined → 统一写成 `{ code: 'INTERNAL_SERVER_ERROR' }`（:182）。语义错误的响应码被序列化出去。
6. `executeField` 返回 null。`author` 类型是可空的 `UserType`（src/schema/index.js:82），`results.author = null`，响应合法：`data.post.author = null`，`data.post.title` 正常。
7. **测试断言**（:539-541）只检查 `errors.some(e => e.message.includes('Unauthorized') || includes('role'))` —— 不断言 `data.post.author === null`、不断言 `title` 仍在、不断言 `path === ["post","author"]`、不断言 error code。**即使 executor 把整个 `data` 置 null、或把错误 path 写错，这个测试照样绿。**

实测 curl 响应（无头）：

```json
{"errors":[{"message":"Unauthorized: Authentication required","path":["post","author"],
            "extensions":{"code":"INTERNAL_SERVER_ERROR"}}],
 "data":{"post":{"author":null,"title":"First Post"}}}
```

### 4.2 用例二：`@auth allows access with correct role`（x-user-role: admin）

1. `contextValue.user = { role: 'admin' }`（src/index.js:213）。
2. `authHooks.before`：`user.role === 'admin'` 通过，不抛错 → `resolveFn` 执行 → `context.loaders.user.load(post.authorId)`（src/schema/index.js:89）。
3. `completeValue(UserType)` → `executeSelectionSet` → `name` 字段 → serialize。
4. 响应 `data.post.author.name = "Alice"`，无 errors。测试通过，且这个用例路径上**确实没有 bug**。

### 4.3 两个用例共同掩盖的最小错误分支

把两个用例的通过条件与 executor 分支对照，真正的问题分支是：

| 分支 | 位置 | 问题 | 为什么测试没抓到 |
|---|---|---|---|
| catch 不分阶段 | executor.js:178-186 | resolver 抛错、directive 抛错、completion 抛错走同一出口，全部 `return null` 不冒泡 | author 恰好是 nullable，不冒泡也合法 |
| extensions 降级 | executor.js:182 | auth 错误码应为 `FORBIDDEN`/`UNAUTHENTICATED`，实为 `INTERNAL_SERVER_ERROR` | 断言只看 message |
| NonNull 检查被绕过 | executor.js:177-186 | resolver 抛错时 `completeValueCatchingError` 根本没被进入，NonNull 语义失效 | 测试里没有 NonNull 的 @auth 字段 |
| 断言弱 | newFeatures.test.js:539-545, :560-565 | 不断言 data 形状、path、code | —— |

**一句话根因：parser/schema/directives 都正确地把 @auth 送到了 executor，错误全部发生在 executor.js:178-186 这个"什么错都吞成 null"的 catch 里；两个用例恰好都落在 nullable 字段上，吞错的后果被类型系统的宽容度掩盖了。**

---

## 5. 手工推演：non-null 列表中第二个元素的 non-null 子字段抛错

场景（与仓库类型同构的最小模型）：

```graphql
type Item { id: String!  name: String! }   # name 的 resolver 对第 2 个元素抛 "name boom"
type Query { items: [Item!]! }
query { items { id name } }
```

### 5.1 规范期望

按 GraphQL spec §6.4（Handling Field Errors）：

- `items[1].name` 抛错 → 记 **一条** error：`{ message: "name boom", path: ["items", 1, "name"] }`；
- `name: String!` 不可空 → null 冒泡到父对象 → `items[1]` 变为 null；
- 列表元素类型 `Item!` 不可空 → **整个列表**变为 null；
- `items: [Item!]!` 不可空 → null 继续冒泡到根 → **`data: null`**（因 data 本身不可空）。

期望响应：`{ "errors": [{...path:["items",1,"name"]}], "data": null }`，且 errors 只有一条。

### 5.2 当前实现逐行对照（实证复现，临时脚本直接调 execute()）

实际输出：

```json
{ "errors": [{ "message": "name boom", "path": ["items", 1, "name"],
               "extensions": { "code": "INTERNAL_SERVER_ERROR" } }],
  "data": { "items": [ {"id":"1","name":"one"},
                       {"name":null,"id":"2"},        ← String! 位置出现 null，响应已非法
                       {"id":"3","name":"three"} ] } }
```

逐行对照（错误沿调用链的足迹）：

| 步骤 | 代码位置 | 规范要求 | 实际行为 |
|---|---|---|---|
| 1. resolver 抛 "name boom" | `await resolveFn` :164 | 记录错误，字段值为"错误 null" | :178 catch 捕获，push 错误（path 正确 ✅） |
| 2. 错误 null 落在 `String!` | :185 `return null` | 必须向父级冒泡 | **直接返回 null，冒泡终止** ❌（NonNull 分支 :210-220 根本没执行到） |
| 3. items[1] 对象完成 | `executeSelectionSet` :312-313 | items[1] 应为 null | 返回 `{id:"2", name:null}` ❌ |
| 4. 元素类型 `Item!` 检查 | `completeValue` :210-220 | 对象内已含非法 null，且元素不可空 | completed 是对象 ≠ null，检查通过 ❌（检查只看整体是否为 null，不看内部） |
| 5. 列表项 catch | :239-241 | `Item!` 出错应使整个列表为 null | catch 把任何错误（含 NonNull 上抛）都压成 `completed.push(null)` —— 即使第 2 步修了冒泡，**到这里又会被这个不分 itemType 的 catch 吃掉** ❌ |
| 6. `[Item!]!` 整体 | :210-220 | data 应为 null | 列表非 null，正常返回 ❌ |

**结论：来源 2（resolver 抛错）的 null 在 executor 里完全不冒泡，非法 null 直接出现在响应里，违反 NonNull 契约。** errors 数组倒是恰好只有一条且 path 正确——这是唯一对的部分。

### 5.3 对照实验：non-null 子字段"返回 null"（而非抛错）时的另一种坏法

把 `name` resolver 改成返回 null（不抛错），`{ obj { id name } }`（obj: Item 可空）：

```json
{ "errors": [ {"message":"Cannot return null for non-nullable field Item.name","path":["obj","name"]},
              {"message":"Cannot return null for non-nullable field Item.name","path":["obj","name"]} ],  ← 重复
  "data": { "obj": null } }
```

逐行机制：

1. resolver 返回 null，正常走到 :177 `return completeValueCatchingError(...)` —— **没有 `await`**；
2. `completeValue` :213 抛 `Cannot return null...` → `completeValueCatchingError` catch **push 第 1 次**（:194），因 `String!` 是 NonNull 执行 :203 `throw error`；
3. 这个 rejection **穿过了 executeField 的 try/catch**——`return promise` 不 await 时，catch 接不到异步 rejection，executeField 的 promise 直接 reject；
4. `executeSelectionSet` :306 的 `.then()` 没有 rejection 分支 → `Promise.all` :312 reject → 冒泡到 `obj` 的 `completeValueCatchingError`；
5. obj 类型可空 → catch 里 **push 第 2 次**（同一个 GraphQLError 对象，:194）→ 返回 null。

也就是说：**冒泡其实是"意外实现的"**——靠 :177 少写一个 `await` 让 promise 穿透 catch；代价是每穿过一层 nullable 边界错误就重复记录一次，且 `Promise.all` 一旦 reject，兄弟字段已完成的 results 被整体丢弃、正在进行中的兄弟字段错误仍会被 push（顺序不定）。同一个 executor 里，"抛错"和"返回 null"两种等价场景产生**完全不同的响应形状**——这是比任何单个 bug 都更能说明问题的设计缺陷。

---

## 6. 风险排序：五个问题如何相互影响

按"对响应正确性的破坏 × 修复时互相踩踏的程度"排序：

### 风险 1（最高）：nullable 传播在两条路径上分别失效 —— executor.js:177-186 + :189-206 + :239-241
- resolver/hook 抛错（含 @auth 拒绝）→ 不冒泡，非法 null 泄漏进响应；
- completion 抛错 → 靠无 await 穿透冒泡，错误重复 push；
- 列表项 catch 不分 itemType → 任何修复到这里的冒泡都会被再吞一次。
- **与所有其他问题耦合**：@auth 时机（风险 2）的修复会改变错误抛出的位置，落进不同的吞错分支；列表并发化（风险 3）会改变 Promise.all 的 reject 时序。

### 风险 2：directive 时机与错误语义 —— directives.js:250-262 + executor.js:154-162, :178-186
- before 钩子在 resolver 前执行，时机本身**正确**（未授权不触发 DataLoader，实证 batched_calls=0）；
- 但钩子抛的普通 Error 被 :182 降级成 `INTERNAL_SERVER_ERROR`，监控/客户端无法区分 401/403 与 500；
- 一旦 @auth 加到 NonNull 字段（如 `createUser: User!`），鉴权失败将直接撞上风险 1 的不冒泡分支：响应里出现非法的部分数据。

### 风险 3：列表串行完成架空 DataLoader —— executor.js:232-242 + dataloader.js:7
- List 分支 `for` 循环内逐项 `await`，第 i+1 项的 `loader.load()` 要等第 i 项**整个子选择集**完成后才发起；DataLoader 的调度是 microtask（dataloader.js:7 `Promise.resolve().then(fn)`），每个 load 独占一个 tick。
- 实证：3 个列表项各 load 一次，batchLoadFn 被调用 **3 次、每次 1 个 key**（期望 1 次 3 个 key）。`{ users { posts { title } } }` 的 N+1 批处理承诺完全失效，`metrics.saved_queries` 恒为 0——`HTTP: returns metrics` 测试只断言类型不断言值，所以照样绿。
- 与风险 5 耦合：改成并发后错误入队顺序从"索引序"变成"完成序"。

### 风险 4：并发 resolver 与共享 errors 数组 —— executor.js:302-312, :494-496
- 同层字段并发、共享 `exeContext.errors`，错误顺序 = 完成顺序，不稳定；
- 根 catch 用 `unshift`（:494/:496）与尾部的顺序约定矛盾；
- `Promise.all` 遇 rejection 立即 reject：兄弟字段的 results 被丢弃，但其已 push 的错误留在 errors 里——响应里可能出现"data 为 null 但 errors 包含兄弟字段错误"的组合。修复风险 3 时必须先决定错误顺序约定（建议按字段在 collectFields 中的出现顺序排序后再序列化）。

### 风险 5（最低）：DataLoader 批次边界与其他执行细节的交互 —— dataloader.js:76-121 + executor.js:360-373
- loader 实例 per-request（loaders.js:20），缓存无跨请求泄漏 ✅；
- 但 `buildResolveInfo` 的 `fieldNodes: []`、`operation: null`（:363/:370）使 stitching 的 `buildSelectionQuery(info,...)` 在 executor 路径上拿不到字段 AST；批处理修复（风险 3）不依赖它，可最后处理。

---

## 7. 分阶段最小修复建议（每步附应增测试）

> 原则：每一步只动一个分支，先修语义再修性能；每步都有能把当前实现钉死的红测。

### 阶段 1：统一 executeField 的错误出口，恢复 NonNull 冒泡（对应风险 1、2）
**最小改动**：
- `executeField` :177 的 `return completeValueCatchingError(...)` 改为 `return await`，让 catch 能接到 completion 错误；
- catch 内判断 `fieldDef.type instanceof GraphQLNonNull`：是则 push 一次后 `throw`（交给上层冒泡），否则 push 一次后 `return null`；
- `completeValueCatchingError` :194 增加去重：error 已是 GraphQLError 且已记录过（或带标记）就不再 push，保证"一个字段错误 = 一条 errors 项"。

**应增测试**：
1. `String!` 子字段 resolver 抛错：`data === null`，errors 恰好 1 条，`path === ["items",1,"name"]`（§5.1 的完整期望）；
2. non-null 子字段返回 null：同上断言，且两条路径响应形状一致（钉死 §5.3 的双轨行为）；
3. nullable 字段抛错：兄弟字段数据不受影响，errors 1 条。

### 阶段 2：列表项错误按 itemType 决定是否上抛（对应风险 1 的 :239-241）
**最小改动**：List 分支的 catch 中 `if (itemType instanceof GraphQLNonNull) throw; else completed.push(null)`。

**应增测试**：
4. `[Item!]` 第 2 个元素出错 → 整个列表为 null（列表本身可空时 `data.items === null`）；
5. `[Item]`（元素可空）第 2 个元素出错 → 列表保留，该位置为 null，其余元素完整。

### 阶段 3：directive 错误语义（对应风险 2）
**最小改动**：`authHooks.before` 抛带 extensions 的错误（`UNAUTHENTICATED`/`FORBIDDEN`），executor 透传 `error.extensions`（:182 已经是这个逻辑，只需钩子侧带上）。

**应增测试**：
6. 强化现有两个 @auth 用例：断言 `data.post.author === null` 且 `data.post.title` 保留、`errors[0].path === ["post","author"]`、`errors[0].extensions.code === "UNAUTHENTICATED"`；
7. 新增：NonNull 字段上的 @auth 拒绝 → null 冒泡到 nullable 边界，errors 1 条。

### 阶段 4：列表并发完成，恢复批处理（对应风险 3、4）
**最小改动**：List 分支改为 `Promise.all(result.map((item,i) => completeValueCatchingError(...)))`；为稳定 errors 顺序，列表内错误先按索引收集再统一 push（executeSelectionSet 同理可按 responseName 的收集序排序）。

**应增测试**：
8. `{ users { posts { title } } }` 断言 `extensions.metrics.saved_queries > 0` 且 `postsByAuthor` 的 batchLoadFn 调用次数 = 1；
9. 列表中多个元素同时出错：errors 按索引序排列，data 形状符合阶段 2 语义。

### 阶段 5：info 完整性（对应风险 5）
**最小改动**：`buildResolveInfo` 传入真实 `fieldNodes` 与 `operation`。

**应增测试**：
10. 经 executor 执行的字段在 resolver 内读 `info.fieldNodes[0].selectionSet` 非空（直接服务 stitching 的 `buildSelectionQuery`）。

---

## 8. 总结

1. **parser、schema、directives 三层都把信息正确送达了 executor；全部执行期缺陷集中在 executor.js 的三个分支**：:178-186（不分阶段吞错）、:239-241（不分 itemType 吞错）、:232-242（串行列表）。
2. 两个 @auth 用例**当前是绿的**，但绿得没有价值：它们落在 nullable 字段上、断言只看 message 子串，恰好绕开所有坏分支。它们应被强化为阶段 3 的守门测试，而不是当作"已覆盖"的依据。
3. 同一个语义错误（non-null 位置出错）在"resolver 抛错"与"resolver 返回 null"两条路径上产生**完全不同的响应**（不冒泡+单错误 vs 冒泡+重复错误），这是修复阶段 1 必须首先统一的行为。
4. 修复顺序必须先行语义（阶段 1→2→3）再动并发（阶段 4）：列表并发化会改变错误顺序与 Promise.all 的 reject 时序，在冒泡语义未固定前动它只会制造新的不确定。

---

## 9. 根因复核与最小修复边界

> 本轮复核方法：启动服务器复跑 `node test/newFeatures.test.js`（结果仍为 **27 passed, 0 failed**）；另用临时探针脚本（已删除）只读调用 `parse / execute / directiveRegistry / schema.getType` 逐步验证，不修改任何仓库文件。以下每条结论均标注了实证来源。复核后对第 3.3 节的一处表述做了修正（见 9.3）。

### 9.1 逐路径复核结论

**字段级 directive 在哪个阶段执行？**
实证：parser 产出的 `author` fieldNode `directives = []`（query 侧无指令，✅ parser 不丢）；`schema.getType('Post').getFields().author.directives = ["auth"]`（✅ schema 原样保留字段定义侧指令）。指令钩子在 `executeField` 内、**resolver 之前**执行（executor.js:154-162 先于 :164）。探针在 user 为 null 时记录到的执行序列为 `["auth.before"]`——resolver 从未出现，`secret` 字段返回 null。结论：**字段定义侧 directive 当前在"字段执行阶段的 resolver 前置钩子"运行，时机正确**；query 侧 directive（`@skip/@include`）则更早，在 `collectFields` 的 `shouldIncludeNode`（:36, :77-96）即被消费，不进入 executeField。两类指令的执行点不同，都符合规范。

**错误对象怎样进入结果？**
钩子/resolver 抛出的普通 `Error` 在 `executeField` 的 catch（:178-186）被包装成 `GraphQLError(message, path, error.extensions || { code: 'INTERNAL_SERVER_ERROR' })`，push 进 `exeContext.errors`，最后由 `execute()` :501-508 映射为 `{message, path, extensions}` 序列化。实证响应：`{"message":"Unauthorized: Authentication required","path":["probe","secret"],"extensions":{"code":"INTERNAL_SERVER_ERROR"}}`。结论：错误进入结果的通道唯一且正确，**但 extensions 在 :182 被无条件降级**——auth 失败对外表现为 500 语义。

**errors.path 在哪一层形成？**
path 完全在**字段分发层**形成：`executeSelectionSet` 的 `fieldPath = [...path, responseName]`（:303），列表层级在 `completeValue` 的 `itemPath = [...path, i]`（:233）追加索引；`executeField` 把这个 path 原样交给 GraphQLError（:143, :181）和 `info.path`（:366）。实证：两级嵌套查询的错误 path 为 `["probe","secret"]`，与分发层拼法一致。**path 机制本身无 bug，所有涉及 path 的问题都是"错误被重复 push"导致的重复条目，而非 path 算错。**

**non-null 子字段失败后 null 应该冒泡到哪个父级？**
规范（§6.4）：冒泡到**最近的 nullable 祖先位置**——nullable 父对象字段则该字段整体置 null（其兄弟字段结果被丢弃），若父链全为 NonNull 则一路冒泡至 `data: null`。探针实证（`must: String!` 上挂抛错的 @auth 钩子，user 为 null）：

| 父级形状 | 当前实际 | 规范期望 |
|---|---|---|
| `wrap: Wrap`（nullable 父） | `data.wrap = {"must":null,"other":"ok"}` —— 非法 null 留在 String! 位置，兄弟 `other` 未被丢弃 | `data.wrap = null`，errors 1 条 `["wrap","must"]` |
| `nnWrap: Wrap!`（NonNull 父） | `data.nnWrap = {"must":null}` —— 冒泡在字段自身即终止 | `data = null`，errors 1 条 `["nnWrap","must"]` |

即：冒泡应止于 `wrap`/`data`，当前止于 `must` 本身（:185 的 `return null`）。

### 9.2 场景 × 根因 × 最小修复边界表

| # | 场景 | 入口 | 实际分支 | 当前结果（实证） | 规范期望 | 根因归属 | 最小修复位置 |
|---|---|---|---|---|---|---|---|
| 1 | nullable 字段 + @auth 拒绝（红测一，`Post.author`） | executeField :154 | :178 catch → :185 return null | `author:null`，errors 1 条，code=`INTERNAL_SERVER_ERROR` | data 形状已对；code 应为 `UNAUTHENTICATED`/`FORBIDDEN` | directives（抛无 extensions 的 Error，directives.js:255/259）+ executor（:182 降级） | authHooks 抛带 extensions 的错误；executor 透传（:182 逻辑已具备，勿动） |
| 2 | 正确角色放行（红测二） | 同上 | 钩子通过 → :164 resolver → :177 completion | `author.name="Alice"`，无 errors ✅ | 同左 | 无 | 无（此路径无 bug） |
| 3 | NonNull 字段 + 钩子/resolver 抛错 | executeField :164 | :178 catch 吞错 → :185 return null，**NonNull 分支 :210-220 未执行** | `{"must":null,"other":"ok"}` 非法 null 泄漏，不冒泡 | 冒泡至最近 nullable 祖先，兄弟结果被丢弃 | executor：catch 不分错误来源、不看 fieldDef.type | executeField catch（:178-186）：NonNull 时 push 后 rethrow |
| 4 | NonNull 字段 completion 阶段为 null | :177 `return`（无 await） | rejection 穿透 catch → Promise.all reject → 上层 completeValueCatchingError 重复 push（:194） | 冒泡"意外成功"但 errors 重复 ×2 | 冒泡且 errors 恰好 1 条 | executor：:177 缺 await + :194 无去重 | :177 加 await；completeValueCatchingError 对同一 GraphQLError 去重 |
| 5 | `[Item!]` 第 2 元素 NonNull 子字段抛错 | completeValue List 分支 :235 | 元素错误被 :239-241 无差别 `push(null)` | 列表保留 null 洞，列表/父级不置 null | 元素 NonNull 出错 → 整个列表置 null，再按列表自身可空性决定 | executor：列表 catch 不判 itemType | List catch（:239-241）：`itemType instanceof GraphQLNonNull` 时 rethrow |
| 6 | 列表元素的 DataLoader 批处理 | completeValue List 循环 :232 | 逐项 await，下一项 load 等上一项子树完成 | 3 元素 → 3 批次 × 1 键（实证），saved_queries=0 | 1 批次 × 3 键 | executor：串行完成 + dataloader microtask 调度（dataloader.js:7，本身正确） | List 分支改 `Promise.all` 并发，错误按索引收拢后再 push |
| 7 | 错误顺序 | executeSelectionSet :302-312 | Promise.all 并发，按完成序 push；根 catch 用 unshift（:494/:496） | 同层多字段出错时顺序不稳定 | 顺序应确定（建议按字段收集序） | executor | 序列化前（:503）按 collectFields 顺序排序；统一 push/unshift 约定 |
| 8 | info 残缺 | buildResolveInfo :360-373 | `fieldNodes:[]`、`operation:null` 硬编码 | stitching 的 buildSelectionQuery 拿不到 AST | fieldNodes/operation 应为真实值 | executor | :150 调用处传入 fieldNodes 与 operation |
| 9 | 参数缺省值 | getArgumentValues :124 | `if (argDef.defaultValue)` 真值判断 | 默认值为原始 falsy 值时被跳过（仓库内默认值均为 AST 节点对象，**当前无实际触发**） | 以 `!== undefined` 判断 | executor（低危） | :124 改存在性判断（可与阶段 1 合并，不单独排期） |

### 9.3 对上一轮结论的修正

- **修正 3.3 节关于 `getArgumentValues` 的表述**：上一轮写"默认值为 `0`/`false`/`\"\"` 时会被跳过"，该分支判断本身如实，但复核确认仓库内所有 `defaultValue` 都是 AST 节点对象（如 directives.js:82 的 `{kind:'StringValue',...}`），真值判断**当前不会被触发**；探针同时发现 `valueFromAST` 对 kind/type 不匹配的默认值静默返回 `null` 而非报错。故将其从"数据流缺陷"降级为低危隐患（表中 #9），不再作为修复阶段的前置项。
- 其余结论（directive 时机正确、:178-186 吞错、:239-241 无差别吞错、串行列表架空批处理、completion 路径重复错误）本轮均复现确认，与上文一致，无矛盾。

### 9.4 明确不应改动的 parser / schema / directive 行为

修复必须限制在 executor 内部及 authHooks 的错误对象上，以下行为**经验证正确，不应改动**：

1. **parser**：字段/片段 AST 保留 `directives` 数组（含 query 侧空数组语义）、`Kind` 枚举、`selectionSet` 结构。改动它会同时影响 complexity.js、stitching.js 两个消费方。
2. **schema.js `getFields()` 的惰性求值与原样返回**（:168-178）：字段定义侧 `directives` 依赖这一透传到达 executor；不要在此增加指令"预处理"或剥离。
3. **`shouldIncludeNode` 对 `@skip/@include` 的收集期消费**（executor.js:77-96）：跳过发生在字段收集阶段是规范行为，不要把它们改成执行期钩子。
4. **`applyFieldDirectives` 的调用时机**（resolver 之前，:154-162）：实证未授权时 resolver 与 DataLoader 均不触发（`batched_calls:0`），这是正确且有价值的短路；需要改的只是钩子抛出的错误对象形态，不是时机。
5. **dataloader.js 的 microtask 批调度**（:7）与 per-request loader 实例（loaders.js:20）：批处理失败的根因在 executor 串行列表，loader 本身无 bug，勿动。
6. **path 的两处生长点**（:303、:233）：path 计算正确，修复重复错误时只做去重，不要改 path 拼法。

---

## 10. 并发执行与 DataLoader 风险矩阵

> 本轮复核方法：沿用前两轮确认的数据流术语（字段分发层 path 生长、:178-186 await 段吞错、:177 无 await 穿透、:194 重复 push、:239-241 无差别吞错）。临时探针脚本（已删除）只读调用 `execute / DataLoader`，不修改仓库文件；基线复跑仍为 **27 passed, 0 failed**。

### 10.1 同一 selection set：resolver 是并行启动的

`executeSelectionSet`（:302-310）在 `for` 循环里**同步连续调用**每个字段的 `executeField`（async 函数，调用即启动），再统一 `await Promise.all`（:312）。因此：

- **同层字段的 resolver 在同一 tick 内并行启动**——这是同层 sibling 的 `loader.load()` 能进入同一 DataLoader 批次的前提（场景 3、4 均实证 `batchCalls=1`）。
- **但列表元素之间不是并行的**：`completeValue` 的 List 分支（:232-242）逐项 `await`，第 i+1 项的整个子树（含其 resolver 与 loader 调用）要等第 i 项完全完成才开始。第一轮已实证：3 个列表项各 load 一次产生 3 个单键批次。
- 结论：**executor 的并发粒度是"同一 selection set 内"，跨列表元素是严格串行的。** 并发模型本身是半对的——对的一层（selection set）带来了正确批处理，错的一层（list）架空了 N+1 防护。

### 10.2 场景推演与实证对照

#### 场景 1a：列表第二项 resolver 抛错（nullable 子字段，`[Item]`）

时序：`items` 完成 → List 循环 i=0 全完成 → i=1 的 `executeField(name)` 在 :164 `await resolveFn` 抛 `boom-2` → :178 catch（await 段）→ push 错误 → :185 return null → i=2 照常开始并完成。

实证：`errors=[{boom-2, ["items",1,"name"]}]`，`data.items=[{id:1,name:a},{id:2,name:null},{id:3,name:c}]`。

| 维度 | 当前保证 | 规范期望 | 判定 |
|---|---|---|---|
| sibling 项 0/2 | 完整保留 ✅ | 保留 | 符合 |
| 错误位置 | null 洞在 [1] ✅（Item 可空） | 同左 | 符合 |
| errors | 1 条，path 正确 ✅ | 1 条 | 符合 |
| 错误顺序 | 索引序（串行的副产品）✅ | 未规定，索引序合理 | 符合 |

**这是唯一完全正确的失败场景**——恰好因为 :178-186 的吞错在 nullable 字段上是合法行为。

#### 场景 1b：列表第二项在 completion 阶段失败（`[Item!]`，子字段 `name!` 返回 null）

时序：i=1 的 `name` 字段 completion 在 :213 抛错 → name 的 `completeValueCatchingError` push（第 1 次）→ :203 因 NonNull rethrow → :177 无 await 穿透 → `executeField(name)` reject → 该项 `executeSelectionSet` 的 Promise.all(:312) reject → 该项的 `completeValueCatchingError` catch 再 push（第 2 次，:194）→ itemType `Item!` NonNull → :203 rethrow → List catch(:239) 无差别压成 `push(null)` → i=2 照常。

实证：`errors` **重复 2 条** `["items",1,"name"]`，`data.items=[item0, null, item2]`。

| 维度 | 当前保证 | 规范期望 | 判定 |
|---|---|---|---|
| sibling 项 0/2 | 保留 | **应被连带丢弃**（Item! 失败 → 整个列表 null） | ❌ 该污染时不污染 |
| 列表本身 | 保留 null 洞 | `items` 整体为 null（若列表亦 NonNull 则继续上冒） | ❌ 冒泡止于 :239 |
| errors | 2 条重复 | 恰好 1 条 | ❌ |
| 失败是否污染无关 sibling | 否 | 是（按冒泡语义） | ❌ 方向相反 |

**关键结论：当前实现里"失败污染 sibling"不是风险而是缺失——Item! 失败时规范要求 sibling 结果被丢弃，当前全部保留。**

#### 场景 2：两个 sibling 以相反顺序失败

时序：`{ a b }`，a 的 resolver 30ms 后抛 `A-failed`，b 立即抛 `B-failed`。两字段同 tick 启动；b 先完成先 push。

实证：`errors=[{B-failed,["b"]},{A-failed,["a"]}]`；把查询改成 `{ b a }` 后 errors **顺序不变**。

| 维度 | 当前保证 | 规范期望 | 判定 |
|---|---|---|---|
| errors 顺序 | 纯完成序，与文档序无关，且受 resolver 耗时不确定影响 | 规范不强制顺序，但服务端实现应确定 | ⚠️ 不确定 |
| data | `{a:null,b:null}` ✅ | 同左 | 符合 |

**风险**：任何对 errors 顺序敏感的客户端/快照测试都会抖动；且根 catch 用 `unshift`（:494/:496）与尾部 push 混用，两种序约定并存。阶段 4 修复（列表并发化）会把列表内错误也从索引序变成完成序，必须在同一阶段统一排序约定。

#### 场景 2b：completion 失败的 sibling 连带（并发版冒泡）

时序：`wrap { other must }`，other 5ms 后成功返回 `'ok'`，must 的 resolver 同步返回 null → completion 失败穿透（同场景 1b 机制）→ Promise.all 在 other 完成前 reject → `wrap` 的 `completeValueCatchingError` 第 2 次 push → wrap 置 null。

实证：`data.wrap=null`，errors 重复 2 条；**other 已成功解析的 `'ok'` 被连带丢弃**。

判定：丢弃 sibling 结果本身**恰好符合规范**（冒泡至 nullable 的 wrap，wrap 整体为 null）——但这是 :177 无 await 穿透的意外产物，代价是 errors 重复，且 other 的 resolver 副作用（如 loader 调用）已发生无法回收。**同一 executor 中，"sibling 是否被失败污染"取决于错误来自 await 段（不污染，场景 1a/2）还是 completion 段（污染，场景 1b/2b），双轨行为在并发语境下再次确认。**

#### 场景 3：DataLoader 局部失败（批次中单个 key 返回 Error）

时序：同层 x/y/z 三字段同 tick 启动 → 三次 `load` 进入同一 `_batch`（dataloader.js:22-32）→ microtask 调度一次 `_dispatchBatch` → batchLoadFn 返回 `[v_good1, Error, v_good2]` → :110-113 按位置 resolve/reject → y 的 resolver promise reject → :178 catch → y=null+1 条错误；x、z 正常。

实证：`batchCalls=1`，`errors=[{load failed: bad, ["y"]}]`，`data={x:"v_good1", y:null, z:"v_good2"}`。

| 维度 | 当前保证 | 判定 |
|---|---|---|
| 批次完整性 | 局部失败不影响同批其他 key ✅（dataloader.js:107-114 逐位分发） | 符合 DataLoader 契约 |
| 失败隔离 | 仅 y=null，sibling 不受污染 ✅（y 为 nullable，:178 吞错合法） | 符合 |
| **缓存语义** | 失败 promise 在 load() 时即入缓存（:39-41），**rejected promise 被永久缓存**：再次 `load('bad')` 直接 reject，`batchCalls` 不增加（实证） | ⚠️ 瞬态错误无法在同请求内重试；与官方 dataloader 行为一致，但调用方需知晓 |
| 批次边界 | `_dispatchBatch` 后 `this._batch=null`（:83），下一 tick 的 load 开新批次 ✅ | 正确 |

#### 场景 4：`@auth` 拒绝与 loader 字段同层并发

时序：`obj { secret owner }` 同 tick 启动 → secret 的 `applyFieldDirectives` 在 resolver 前抛 `Unauthorized`（:154，await 段）→ :178 catch → secret=null；owner 的 resolver 同 tick 已调 `load('u1')` → 1 批次正常返回。

实证：`errors=[{Unauthorized, ["obj","secret"]}]`，`data.obj={secret:null, owner:"user_u1"}`，批次 `[["u1"]]`。

| 维度 | 当前保证 | 判定 |
|---|---|---|
| auth 失败不阻塞 sibling | ✅ 两字段并行启动，loader 字段照常完成 | 符合 |
| auth 自身短路 | ✅ secret 的 resolver 未执行（第三轮实证 `["auth.before"]`），被保护字段的 loader 不会发起 | 符合 |
| 错误语义 | code=`INTERNAL_SERVER_ERROR`（:182 降级） | ❌ 同第 9 节表 #1 |

### 10.3 DataLoader 生命周期：严格限制在单次请求内

逐层核验（源码引用）：

| 层 | 机制 | 生命周期判定 |
|---|---|---|
| 实例 | `createLoaders()` 在 `executeGraphQLRequest` 内每次请求调用（src/index.js:206），返回全新 `user/post/postsByAuthor` 三个 DataLoader | ✅ 严格 per-request，无跨请求共享 |
| 缓存 | 实例属性 `this._cache = new Map()`（dataloader.js:5），随实例销毁 | ✅ 无跨请求泄漏；请求内缓存含 rejected promise（场景 3 实证） |
| 队列 | `this._batch` 实例属性，dispatch 后置 null（:83）；调度为 microtask（:7 `Promise.resolve().then(fn)`） | ✅ 批次边界 = 当前 tick 内的 load 调用集合 |
| 指标 | `LoaderMetrics` 同为 createLoaders 内新建（loaders.js:21），经 `metrics` 传入 execute（src/index.js:228） | ✅ per-request |

**批次边界与 executor 的交互才是问题所在**：批次按 tick 切分，而 executor 对列表元素串行 await——每个元素的 load 独占一个 tick ⇒ 每元素一个单键批次（第一轮实证 3 元素 3 批次）。同层 sibling 同 tick 启动 ⇒ 正常合批（本轮场景 3、4 实证）。**DataLoader 本身队列/缓存/生命周期全部正确且 per-request；唯一破坏者仍是 executor 的串行列表分支（:232-242）。**

### 10.4 风险矩阵汇总

| 场景 | 调用时序特征 | 当前 data | 当前 errors（含顺序） | 规范期望 | 主要失配分支 | 风险级 |
|---|---|---|---|---|---|---|
| 1a 列表项 resolver 抛错（nullable） | 串行逐项，错误就地吞 | sibling 保留 + null 洞 | 1 条，索引序 | 同当前 | 无 | 低（唯一正确路径） |
| 1b 列表项 completion 失败（Item!） | 穿透 reject，List catch 压洞 | sibling 保留 + null 洞 | **2 条重复** | items 整体 null，1 条 | :177 无 await + :194 无去重 + :239 不判 itemType | 高 |
| 2 sibling 反序失败 | 并行启动，完成序 push | 两字段均 null ✅ | 完成序，不稳定 | 顺序应确定 | :312 无排序 + :494 unshift 混用 | 中 |
| 2b completion 失败连带 sibling | Promise.all 提前 reject | wrap 整体 null（符合规范但属意外） | 2 条重复 | 同 data 形状，1 条 | 同 1b | 高 |
| 3 loader 批次局部失败 | 同 tick 合批，逐位分发 | 仅失败字段 null ✅ | 1 条，path 正确 | 同当前；注意 rejected promise 被缓存 | 无（executor 侧）；缓存语义需文档化 | 低 |
| 4 @auth 拒绝 + loader 同层 | 并行启动，auth 短路自身 resolver | secret null + owner 正常 ✅ | 1 条，code 降级 | 同 data；code 应为 401/403 语义 | :182 extensions 降级 | 中 |

**对修复计划的约束更新**（与第 7 节阶段顺序一致并细化）：

1. 阶段 1（统一 executeField 错误出口）必须先于一切：它同时消灭场景 1b/2b 的重复错误与双轨污染行为。
2. 阶段 2（List catch 判 itemType）会让场景 1b 从"该污染不污染"变为规范冒泡——注意这会使 sibling 结果被丢弃，属于**行为变更**，需要配套红测钉死 `items === null`。
3. 阶段 4（列表并发化）会把列表从"串行、索引序错误"变为"并行、完成序错误"，因此**错误排序约定必须与并发化同 commit 落地**，否则场景 1a 这个当前唯一全对的路径会退化出顺序不稳定的新风险。
4. DataLoader 无需任何修改；场景 3 暴露的"rejected promise 永久缓存"为约定行为，修复文档中注明即可。
