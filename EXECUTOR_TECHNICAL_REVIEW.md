# Executor 深度技术审查

> 审查对象: [src/graphql/executor.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js)
> 审查日期: 2026-08-02
> 审查方法: 静态代码走查 + 运行时行为验证（不修改业务代码与测试代码）

---

## 目录

1. [架构与职责概览](#1-架构与职责概览)
2. [完整调用链与数据流](#2-完整调用链与数据流)
3. [errors / path / context / variables / null 的生命周期](#3-errors--path--context--variables--null-的生命周期)
4. [两个 @auth 用例逐步根因追踪](#4-两个-auth-用例逐步根因追踪)
5. [non-null 列表中第二个元素 non-null 子字段抛错：手工推演](#5-non-null-列表中第二个元素-non-null-子字段抛错手工推演)
6. [风险排序（按严重程度）](#6-风险排序按严重程度)
7. [分阶段修复建议与测试](#7-分阶段修复建议与测试)
8. [根因复核与最小修复边界（二次验证修正）](#8-根因复核与最小修复边界二次验证修正)
9. [并发执行与 DataLoader 风险矩阵](#9-并发执行与-dataloader-风险矩阵)

---

## 1. 架构与职责概览

### 1.1 四层职责划分

| 层 | 文件 | 职责 | 不负责 |
|---|---|---|---|
| **Parser** | [parser.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/parser.js) | 词法分析 + 语法分析，产出 AST。`Field` 节点上挂载 `directives`（如 `@skip`、`@include`） | 不执行、不校验类型、不关心 schema |
| **Schema** | [schema.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/schema.js)、[schema/index.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/schema/index.js) | 定义类型系统（`GraphQLNonNull`/`GraphQLList`/`GraphQLObjectType` 等）、字段 resolve 函数、字段上的 directive AST 节点（如 `@auth`） | 不解析查询、不执行 resolve |
| **Directives** | [directives.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js) | 维护 directive 注册表与 before/after 钩子；`applyFieldDirectives` 遍历查询级和字段定义级 directive 并执行钩子 | 不决定 null 传播、不构建响应 |
| **Executor** | [executor.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js) | 编排执行：字段收集 → directive 判断 → resolver 调用 → 子选择集递归 → 列表处理 → 结果组装 → 错误收集与 null 传播 | 不解析查询、不定义类型、不实现具体 directive 逻辑 |

### 1.2 Executor 核心函数清单

| 函数 | 行号 | 职责 |
|---|---|---|
| `ExecutionContext` | [L19-L30](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L19-L30) | 持有 schema、fragments、rootValue、contextValue、variableValues、errors 数组、metrics、directiveContext |
| `collectFields` | [L32-L75](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L32-L75) | 遍历 selectionSet，按 responseName 分组收集 Field 节点；处理 FragmentSpread / InlineFragment；调用 `shouldIncludeNode` 判断 `@skip`/`@include` |
| `shouldIncludeNode` | [L77-L96](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L77-L96) | 对每个 directive 节点判断 `@skip(if:)` 和 `@include(if:)` |
| `executeField` | [L135-L187](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L135-L187) | 单字段执行：取 fieldDef → buildInfo → before directive → resolveFn → after directive → `completeValueCatchingError`；try/catch 兜底返回 null |
| `completeValueCatchingError` | [L189-L207](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L189-L207) | 包裹 `completeValue`，捕获错误推入 errors；NonNull 类型则 re-throw，否则返回 null |
| `completeValue` | [L209-L267](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L209-L267) | 类型完成：NonNull 解包检查 → null 短路 → List 逐项完成 → Scalar/Enum 序列化 → Interface/Union 类型解析 → Object 递归 `executeSelectionSet` |
| `executeSelectionSet` | [L285-L314](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L285-L314) | 合并 fieldNodes 的 selectionSet → collectFields → 对每个 responseName 启动 `executeField`，用 `Promise.all` 并发，结果写入 `results` |
| `execute` | [L398-L520](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L398-L520) | 入口：选择 operation → 变量校验 → 构建 ExecutionContext → 确定 rootType → 调用 `executeSelectionSet` → 组装 `{data, errors, extensions}` |
| `buildResolveInfo` | [L360-L373](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L360-L373) | 构建第 4  resolver 参数 `info` |

---

## 2. 完整调用链与数据流

### 2.1 一次查询的完整调用链

以 `{ post(id: "1") { title author { name } } }` 为例：

```
execute()                                  ← 入口
  ├─ 选择 operation, 收集 fragments
  ├─ 变量使用检查 (collectUsedVariables)
  ├─ new ExecutionContext(...)
  ├─ rootType = schema.getQueryType()       ← Query
  └─ executeSelectionSet(Query, [operation], [])
       │
       ├─ 合并 fieldNodes[0].selectionSet  ← { post { title author { name } } }
       ├─ collectFields(Query, selectionSet, fields)
       │    └─ shouldIncludeNode(@skip/@include) 对每个 Field 判断
       │    └─ fields = { post: [FieldNode(post)] }
       │
       └─ for "post" in fields:
            executeField(Query, rootValue, [FieldNode(post)], ["post"])
              ├─ getFieldDef → Post 字段定义 (type: PostType, nullable)
              ├─ buildResolveInfo
              ├─ getArgumentValues → { id: "1" }
              ├─ try {
              │    applyFieldDirectives(Before)          ← 无 @auth on post
              │    result = await resolveFn()           ← store.getPost("1") → Post 对象
              │    applyFieldDirectivesAfter(After)
              │    return completeValueCatchingError(PostType, ...)
              │      └─ completeValue(PostType, result)
              │           └─ result 非 null, PostType 是 Object
              │           └─ executeSelectionSet(PostType, [FieldNode(post)], ["post"])
              │                │
              │                ├─ collectFields → fields = {
              │                │     title:  [FieldNode(title)],
              │                │     author: [FieldNode(author)]
              │                │   }
              │                │
              │                └─ Promise.all([                     ← ⚠️ title 和 author 并发
              │                     executeField(Post, post, title,  ["post","title"])
              │                     executeField(Post, post, author, ["post","author"])
              │                   ])
              │                     │
              │                     ├─ title:  completeValueCatchingError(String!) → "First Post"
              │                     └─ author: applyFieldDirectives → authHooks.before throws
              │                                → catch → push error → return null
              │   }
              └─ catch (error) { push error; return null }          ← author 的错误在此捕获
```

### 2.2 主要函数数据流图

```
                         ┌──────────────┐
                         │   execute()  │
                         │  (entry)     │
                         └──────┬───────┘
                                │ document, schema, contextValue, variableValues
                                ▼
                         ┌──────────────────┐
                         │ ExecutionContext  │
                         │  .errors = []     │
                         │  .variableValues  │
                         │  .contextValue    │
                         └──────┬───────────┘
                                │
                                ▼
                   ┌─────────────────────────┐
                   │   executeSelectionSet()  │
                   │  collectFields()         │
                   │  Promise.all(fields)     │
                   └──┬───────────────────┬───┘
                      │                   │
              field A │                   │ field B
                      ▼                   ▼
              ┌──────────────┐    ┌──────────────┐
              │ executeField │    │ executeField │
              │  before dir  │    │  before dir  │
              │  resolveFn   │    │  resolveFn   │
              │  after dir   │    │  after dir   │
              └──────┬───────┘    └──────┬───────┘
                     │                   │
                     ▼                   ▼
          ┌─────────────────────┐  ┌─────────────────────┐
          │completeValueCatching│  │completeValueCatching│
          │       Error()       │  │       Error()       │
          │ catch → errors.push │  │ catch → errors.push │
          │ NonNull → re-throw  │  │ NonNull → re-throw  │
          └──────────┬──────────┘  └──────────┬──────────┘
                     ▼                        ▼
              ┌──────────────┐        ┌──────────────┐
              │ completeValue│        │ completeValue│
              │ NonNull      │        │ NonNull      │
              │ List (sequential)     │ List (sequential)
              │ Scalar       │        │ Scalar       │
              │ Object → ────┼────────┼──────────────┼──→ 递归回 executeSelectionSet
              └──────────────┘        └──────────────┘
```

### 2.3 列表处理的调用链

`completeValue` 中 `GraphQLList` 分支（[L226-L244](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L226-L244)）：

```
completeValue(GraphQLList(itemType), resultArray)
  │
  ├─ if !Array.isArray(result) → result = [result]   ← 非数组自动包装
  │
  └─ for (let i = 0; i < result.length; i++) {       ← ⚠️ 串行 await，非并发
       itemPath = [...path, i]
       try {
         completed[i] = await completeValueCatchingError(itemType, ..., itemPath, result[i])
           └─ completeValue(itemType, result[i])
                └─ if Object → executeSelectionSet(...) ← 递归
       } catch (error) {
         completed[i] = null                           ← ⚠️ 吞掉 NonNull re-throw
       }
     }
  return completed
```

**关键观察**: 列表项使用 `for` + `await` **串行**处理，而非 `Promise.all` 并发。这直接影响 DataLoader 批次合并（见第 6 节）。

---

## 3. errors / path / context / variables / null 的生命周期

### 3.1 errors

| 阶段 | 位置 | 行为 |
|---|---|---|
| **创建** | [execute() L399](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L399) | `const errors = []` — 入口局部变量，仅用于 operation 选择阶段的变量校验错误 |
| **创建** | [ExecutionContext L26](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L26) | `this.errors = []` — 执行阶段的全局错误收集器，贯穿整个执行树 |
| **推入** | [executeField L141-L145](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L141-L145) | 字段不存在时推入 `GRAPHQL_VALIDATION_FAILED` |
| **推入** | [executeField L179-L184](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L179-L184) | resolver/directive 抛错时推入，code 默认为 `INTERNAL_SERVER_ERROR` |
| **推入** | [completeValueCatchingError L193-L200](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L193-L200) | completeValue 抛错时推入；若已是 GraphQLError 则直接推入，否则包装 |
| **转换** | [execute L502-L508](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L502-L508) | 最终序列化为 `{message, path, extensions}` 纯对象 |
| **⚠️ 重复** | executeField catch + CVCE catch | 当 CVCE 因 NonNull re-throw 时，executeField 的 catch 会**再次**创建并推入一个新的 GraphQLError，造成同一条错误出现两次 |

**错误重复的精确路径**:

1. `completeValue` 在 NonNull 检查中 `throw new GraphQLError(...)` （[L213](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L213)）
2. `completeValueCatchingError` catch 块推入该 GraphQLError（[L194](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L194)），因 `returnType instanceof GraphQLNonNull` re-throw（[L203](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L203)）
3. 该 re-throw 被 `executeField` 的 catch 捕获（[L178](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178)），catch **不检查** error 是否已是 GraphQLError，直接 `new GraphQLError(error.message, path, error.extensions || ...)` 并推入（[L179-L184](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L179-L184)）
4. 结果：同一条 NonNull 错误在 `exeContext.errors` 中出现两次，message/path 完全相同

### 3.2 path

| 阶段 | 位置 | 行为 |
|---|---|---|
| **创建** | [execute L485-L491](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L485-L491) | 根 path 为 `[]` |
| **扩展（字段）** | [executeSelectionSet L303](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L303) | `const fieldPath = [...path, responseName]` — 每层对象字段追加 responseName（alias 优先） |
| **扩展（列表索引）** | [completeValue L233](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L233) | `const itemPath = [...path, i]` — 每个列表项追加数字索引 |
| **传递** | 作为参数贯穿 `executeField → completeValueCatchingError → completeValue`，并写入 `GraphQLError.path` 和 `info.path` |
| **潜在问题** | [buildResolveInfo L366](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L366) | `info.path = path` 直接存引用。虽然每次扩展都用 `[...path, x]` 创建新数组，所以不会交叉污染，但如果外部 resolver  mutate 了 `info.path`，会影响后续逻辑 |

### 3.3 context

| 阶段 | 位置 | 行为 |
|---|---|---|
| **创建** | [src/index.js L209-L214](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L209-L214) | `contextValue = { req, res, loaders, user }`，在 executor 外部创建 |
| **传入** | [execute L457-L465](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L457-L465) | 存入 `ExecutionContext.contextValue` |
| **传递** | `executeField` → `applyFieldDirectives(context)`、`resolveFn(source, args, context, info)`、`completeValue`（Interface/Union 的 `resolveAbstractType`） |
| **转换** | Executor 不转换 context，但 directive hook 和 resolver 可读写 |
| **@auth 使用** | [directives.js L250-L261](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L250-L261) | `authHooks.before` 读取 `context.user`，判断 `user.role` |

### 3.4 variables

| 阶段 | 位置 | 行为 |
|---|---|---|
| **创建/校验** | [src/index.js L164](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L164) | `getVariableValues(schema, operation, variables)` 在 executor **外部**完成类型强制转换与校验 |
| **传入** | [execute L462](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L462) | `variableValues` 存入 `ExecutionContext` |
| **使用** | `shouldIncludeNode`（@skip/@include 条件）、`getArgumentValues`（字段参数）、`getDirectiveArgs`（directive 参数） |
| **二次校验** | [execute L429-L455](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L429-L455) | executor 内部还做了一次"使用但未声明"变量检查（`collectUsedVariables`），与外部 `validateVariableValues` 有重叠但不同 |
| **丢失** | 无 |

### 3.5 null（最关键的数据流）

null 在执行中有**四个来源**和**两个传播通道**，当前实现存在断裂。

**来源：**

1. **Resolver 返回 null** — `completeValueCatchingError` 接收 null，进入 `completeValue`
2. **Resolver 抛错** — `executeField` catch 块直接返回 null，**不经过** `completeValueCatchingError`
3. **字段不存在** — `executeField` 返回 null（[L146](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L146)）
4. **defaultResolveFn 找不到属性** — 返回 null（[L348](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L348)）

**规范传播通道（GraphQL spec）：**

```
子字段 resolver 返回 null
  → 若子字段类型是 NonNull：completeValue 抛错
    → completeValueCatchingError 推入错误，re-throw（因为 NonNull）
      → 父级 completeValueCatchingError 捕获
        → 若父级也是 NonNull：继续 re-throw（null 向上冒泡）
        → 若父级是 nullable：返回 null（冒泡停止）
```

**当前实现的断裂点：**

| 断裂点 | 位置 | 后果 |
|---|---|---|
| **executeField catch 吞掉 CVCE 的 re-throw** | [L178-L186](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L186) | CVCE re-throw 的 NonNull 错误被 catch 捕获后返回 null，而非继续向上抛。父级 `executeSelectionSet` 的 `Promise.all` 永远不会 reject，null 传播在 Object 层级中断 |
| **List catch 块吞掉 NonNull re-throw** | [L239-L241](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L239-L241) | 列表项的 NonNull 错误被捕获后 push null，列表不会变成 null，外层 NonNull(List) 只检查数组本身非 null |
| **Resolver 抛错时绕过 CVCE** | [L153-L177](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L153-L177) | `applyFieldDirectives` 或 `resolveFn` 抛错时直接进入 catch 返回 null，`fieldDef.type` 的 NonNull 包装从未被检查 |
| **executeSelectionSet 不检查子字段 NonNull** | [L302-L313](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L302-L313) | `executeField` 总是 resolve（不 reject），Promise.all 永远不抛，Object 层级无法感知子字段 NonNull 违规 |

---

## 4. 两个 @auth 用例逐步根因追踪

测试文件: [test/newFeatures.test.js](file:///Users/huwenjie/项目/gsb/gsb-00380/test/newFeatures.test.js)

### 4.1 用例一：未授权访问被拒绝（L527-L546）

```javascript
test('Directives: @auth rejects unauthorized access', async () => {
  const result = await graphqlRequest(`
    query {
      post(id: "1") {
        title
        author {
          name
        }
      }
    }
  `);
  const hasAuthError = result.body.errors && result.body.errors.some(
    e => e.message.includes('Unauthorized') || e.message.includes('role')
  );
  if (!hasAuthError) throw new Error('Expected authorization error for author field');
});
```

**Schema 定义**（[schema/index.js L81-L93](file:///Users/huwenjie/项目/gsb/gsb-00380/src/schema/index.js#L81-L93)）:

```javascript
author: {
  type: UserType,                                    // ← nullable，非 NonNull
  directives: [
    { kind: 'Directive', name: { kind: 'Name', value: 'auth' },
      arguments: [{ name: { kind: 'Name', value: 'role' },
                    value: { kind: 'StringValue', value: 'admin' } }] }
  ],
  resolve: (post, _args, context) => {
    if (context.loaders && context.loaders.user) {
      return context.loaders.user.load(post.authorId);
    }
    return store.getUser(post.authorId);
  },
}
```

**Context 创建**（[src/index.js L213](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L213)）:

```javascript
user: req.headers['x-user-role'] ? { role: req.headers['x-user-role'] } : null,
// 无 header 时 → user: null
```

**逐步追踪**:

1. **Parser 阶段**: `parse()` 将查询解析为 AST。`author` Field 节点的 `directives` 为空数组（`@auth` 是 schema 字段定义上的 directive，不在查询中）。Parser 职责到此结束，无问题。

2. **Schema 阶段**: `PostType.getFields()` 返回 `author` 字段定义，其中 `directives` 包含原始 AST 节点 `{kind:'Directive', name:{value:'auth'}, arguments:[...]}`。`type` 为 `UserType`（nullable Object）。Schema 职责到此结束，无问题。

3. **Executor 阶段 — executeSelectionSet(PostType)**:
   - `collectFields` 收集到 `title` 和 `author` 两个字段
   - `Promise.all` 并发启动两个 `executeField`

4. **executeField("author")** — [L135-L187](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L135-L187):
   - `fieldDef` = PostType.author，`fieldDef.type` = UserType（nullable）
   - `info` 由 `buildResolveInfo` 构建
   - `args` = `{}`（author 字段无参数）
   - **L154**: `await applyFieldDirectives(exeContext, fieldDef, fieldNode, source, args, context, info)`

5. **applyFieldDirectives** — [directives.js L128-L190](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L128-L190):
   - `queryDirectives` = `[]`（查询中 author 上无 directive）
   - `fieldDirectives` = `[{kind:'Directive', name:{value:'auth'}, ...}]`（来自 fieldDef.directives）
   - 遍历 fieldDirectives:
     - `directiveName` = `"auth"`
     - `directiveDef` = `registry.getDirective("auth")` → authDirective 定义
     - `directiveArgs` = `getDirectiveArgs(...)` → `{ role: "admin" }`
     - `hooks` = `registry.getHooks("auth")` → `authHooks`
     - **L170-L180**: `await hooks.before({ directiveArgs: {role:"admin"}, source, args, context: {user:null}, info, fieldDef, fieldNode })`

6. **authHooks.before** — [directives.js L250-L261](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L250-L261):
   ```javascript
   before: ({ directiveArgs, context }) => {
     const requiredRole = directiveArgs.role;  // "admin"
     const user = context.user;                // null
     if (!user) {
       throw new Error('Unauthorized: Authentication required');  // ← 在此抛出
     }
     if (user.role !== requiredRole) { ... }
   }
   ```
   - 抛出的是**原生 `Error`**，不是 `GraphQLError`，没有 `extensions`

7. **回到 executeField catch 块** — [L178-L186](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L186):
   ```javascript
   } catch (error) {
     const graphQLError = new GraphQLError(
       error.message || String(error),           // "Unauthorized: Authentication required"
       path,                                     // ["post", "author"]
       error.extensions || { code: 'INTERNAL_SERVER_ERROR' }  // ← 原生 Error 无 extensions
     );
     exeContext.errors.push(graphQLError);
     return null;                                // ← 返回 null
   }
   ```

8. **结果组装**:
   - `executeSelectionSet(PostType)` 的 `results.author = null`，`results.title = "First Post"`
   - `data.post = { title: "First Post", author: null }`
   - `errors = [{ message: "Unauthorized: Authentication required", path: ["post","author"], extensions: { code: "INTERNAL_SERVER_ERROR" } }]`

9. **测试断言**: 检查 `errors.some(e => e.message.includes('Unauthorized'))` → true → **测试通过**

### 4.2 用例二：正确角色允许访问（L548-L566）

```javascript
test('Directives: @auth allows access with correct role', async () => {
  const result = await graphqlRequest(`
    query { post(id: "1") { title author { name } } }
  `, {}, { 'x-user-role': 'admin' });
  if (result.body.errors) throw new Error(result.body.errors[0].message);
  if (!result.body.data.post.author) throw new Error('Expected author data with admin role');
});
```

**与用例一的差异**: header `x-user-role: admin` → `context.user = { role: "admin" }`

**逐步追踪**:

1-4. 同用例一

5. **authHooks.before**:
   - `user = { role: "admin" }`，`requiredRole = "admin"`
   - `user.role !== requiredRole` → false，不抛错
   - hook 正常返回 undefined

6. **继续 executeField**:
   - **L164**: `result = await resolveFn(post, args, context, info)`
   - `context.loaders.user` 存在（由 `createLoaders()` 创建），调用 `context.loaders.user.load(post.authorId)` → DataLoader 返回 Promise
   - await 后得到 User 对象 `{ id: "1", name: "Alice", email: "alice@example.com" }`
   - **L166-L175**: `applyFieldDirectivesAfter`（auth 无 after hook，直接返回 result）

7. **completeValueCatchingError(UserType, userObj)**:
   - `completeValue(UserType, userObj)` → Object 类型
   - `executeSelectionSet(UserType, userObj, fieldNodes, ["post","author"])`
   - collectFields 收集到 `name`
   - `executeField("name")` → resolveFn 返回 "Alice" → completeValue(String!) → "Alice"
   - 返回 `{ name: "Alice" }`

8. **结果**: `data.post.author = { name: "Alice" }`，无 errors → **测试通过**

### 4.3 最小错误分支与职责判定

**最小错误分支**（用例一）:

```
authHooks.before()                    [directives.js L254-L256]
  throw new Error('Unauthorized...')  ← 错误起源（原生 Error）
    ↓
applyFieldDirectives()                [directives.js L170]
  await hooks.before() reject
    ↓
executeField() try block              [executor.js L154]
  await applyFieldDirectives() reject
    ↓
executeField() catch                  [executor.js L178-L186]
  new GraphQLError(msg, path, {code: INTERNAL_SERVER_ERROR})  ← 错误分类
  exeContext.errors.push(...)
  return null                         ← null 产生（author 是 nullable，此处理论正确）
```

**职责划分**:

| 层 | 是否有过错 | 说明 |
|---|---|---|
| **Parser** | ❌ 无 | `@auth` 是 FIELD_DEFINITION 位置的 directive，本就不出现在查询 AST 中。parser 正确解析了查询中的 `@skip`/`@include` |
| **Schema** | ❌ 无 | 正确存储了 `@auth` directive 的 AST 节点和 `type: UserType`（nullable）。`author` 设计为 nullable 是有意为之（授权失败时返回 null） |
| **Directives** | ⚠️ 部分 | `authHooks.before` 抛出原生 `Error` 而非 `GraphQLError`，导致 executor 无法识别错误类别。应抛出带 `extensions.code = 'UNAUTHENTICATED'` 或 `'FORBIDDEN'` 的 GraphQLError |
| **Executor** | ⚠️ 部分 | (1) 对所有非 GraphQLError 统一标记 `INTERNAL_SERVER_ERROR`，无法区分认证失败和内部错误；(2) **更严重的隐患**：当 before-directive 抛错时，catch 直接返回 null 而不经过 `completeValueCatchingError`。当前因为 `author` 是 nullable 所以结果"碰巧正确"，但如果 `author` 是 `UserType!`（NonNull），null 不会向上冒泡，这违反 spec |

**测试通过但掩盖的问题**:

1. **错误码不正确**: 认证失败返回 `INTERNAL_SERVER_ERROR`（500 类语义），应为 `UNAUTHENTICATED`（401 类语义）。测试只检查 message 包含 "Unauthorized"，不检查 code。
2. **NonNull 字段的 directive 错误不会传播**: 如果字段定义为 `author: UserType!` 且 @auth 失败，当前实现返回 `null` 给 `executeSelectionSet`，但 NonNull 包装从未被检查，`data.post.author` 将是 `null`（违反 NonNull 契约），而不是让 `data.post` 变成 `null`。
3. **before-directive 抛错时 resolver 被跳过是正确的**，但 after-directive 在 resolver 成功后抛错时，结果已经产生，错误处理路径不同——这个不对称性在当前代码中没有问题，但值得记录。

---

## 5. non-null 列表中第二个元素 non-null 子字段抛错：手工推演

### 5.1 场景定义

假设有以下 schema：

```graphql
type Query {
  users: [User!]!
}
type User {
  id: ID!
  name: String!
}
```

Resolver 返回：

```javascript
users: () => [
  { id: "1", name: "Alice" },
  { id: "2", name: () => { throw new Error("Name DB error"); } },  // name resolver 抛错
  { id: "3", name: "Carol" },
]
```

类型包装链: `GraphQLNonNull(GraphQLList(GraphQLNonNull(UserType)))`，其中 `UserType.name` 是 `GraphQLNonNull(GraphQLString)`。

### 5.2 GraphQL 规范期望

Null 冒泡规则：当 NonNull 字段解析为 null 或抛错时，该字段变为 null，然后**向上冒泡**到最近的 nullable 父级；如果一路冒泡到 root，`data` 变为 null。

冒泡链：

```
users[1].name (String!) 抛错
  → name = null，违反 String!
  → 冒泡到 users[1] (User!)，users[1] = null，违反 User!
  → 冒泡到 users 列表 ([User!]!)，列表包含 null 在 NonNull 位置
  → users = null，违反 [User!]!
  → 冒泡到 data，data = null
```

**规范期望响应**:

```json
{
  "data": null,
  "errors": [
    {
      "message": "Name DB error",
      "path": ["users", 1, "name"],
      "extensions": { "code": "INTERNAL_SERVER_ERROR" }
    }
  ]
}
```

### 5.3 当前实现实际行为（运行时验证结果）

通过直接调用 `execute()` 并传入上述 schema 进行验证，实际返回：

```json
{
  "data": {
    "users": [
      { "id": "1", "name": "Alice" },
      { "id": "2", "name": null },
      { "id": "3", "name": "Carol" }
    ]
  },
  "errors": [
    {
      "message": "Name DB error",
      "path": ["users", 1, "name"],
      "extensions": { "code": "INTERNAL_SERVER_ERROR" }
    }
  ]
}
```

**规范违规**:
- `data.users[1].name` 是 `null`，但 `name` 声明为 `String!` → **违规**
- `data.users[1]` 是一个对象（非 null），但列表项声明为 `User!`，且其非空字段为 null → **违规**
- `data.users` 是非 null 数组，`data` 是非 null 对象 → **违规**（规范要求全为 null）

### 5.4 逐行对照

#### 第一层：executeField("name") — resolver 抛错

[executor.js L153-L186](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L153-L186):

```javascript
try {
  await applyFieldDirectives(...);
  let result = await resolveFn(source, args, ...);  // ← L164: 抛 Error("Name DB error")
  result = await applyFieldDirectivesAfter(...);    // ← 未执行
  return completeValueCatchingError(...);            // ← 未执行！fieldDef.type=String! 从未被检查
} catch (error) {
  const graphQLError = new GraphQLError(
    error.message,           // "Name DB error"
    path,                    // ["users",1,"name"]
    error.extensions || { code: 'INTERNAL_SERVER_ERROR' }
  );
  exeContext.errors.push(graphQLError);
  return null;               // ← 直接返回 null，String! 的 NonNull 检查被完全绕过
}
```

**问题**: resolver 抛错时，`completeValueCatchingError` 未被调用。`fieldDef.type` 是 `GraphQLNonNull(GraphQLString)`，但从未检查。`executeField` 返回 `null`，调用方 `executeSelectionSet` 无法区分"nullable 字段正常返回 null"和"NonNull 字段出错返回 null"。

#### 第二层：executeSelectionSet(UserType) — 不传播子字段 null

[executor.js L302-L313](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L302-L313):

```javascript
for (const responseName in fields) {
  const fieldPath = [...path, responseName];
  const fieldNodesForName = fields[responseName];
  const promise = executeField(exeContext, runtimeType, rootValue, fieldNodesForName, fieldPath)
    .then(result => {
      results[responseName] = result;    // results.name = null
    });
  promises.push(promise);
}
await Promise.all(promises);              // 永远不 reject，因为 executeField 内部 catch 了所有错误
return results;                           // 返回 { id: "2", name: null }
```

**问题**: `executeField` 的 Promise 永远 resolve（因为内部 catch 返回 null），所以 `Promise.all` 永远不抛。`executeSelectionSet` 无法感知子字段的 NonNull 违规，返回包含 null 的对象。

#### 第三层：completeValue(UserType) — 不检查子字段

[executor.js L262-L264](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L262-L264):

```javascript
if (runtimeType instanceof GraphQLObjectType) {
  return executeSelectionSet(exeContext, runtimeType, result, fieldNodes, path);
  // 返回 { id: "2", name: null }，不检查 name 是否违反 NonNull
}
```

#### 第四层：completeValue(NonNull(UserType)) — 只检查对象本身非 null

[executor.js L210-L220](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L210-L220):

```javascript
if (returnType instanceof GraphQLNonNull) {
  const completed = await completeValue(exeContext, returnType.ofType, ...);
  // completed = { id: "2", name: null } — 不是 null
  if (completed === null) {
    throw new GraphQLError(...);  // ← 不触发，因为 completed 是对象不是 null
  }
  return completed;               // ← 直接返回包含 null 的对象
}
```

**问题**: NonNull 检查只做 `completed === null`，不检查对象内部是否有 NonNull 子字段为 null。这是合理的——因为子字段的 NonNull 违规应该已经通过异常传播上来了。但由于第二层和第一层的断裂，异常从未到达这里。

#### 第五层：completeValue(List) — 串行处理，catch 吞掉 NonNull

[executor.js L232-L243](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L232-L243):

```javascript
for (let i = 0; i < result.length; i++) {
  const itemPath = [...path, i];
  try {
    const completedItem = await completeValueCatchingError(
      exeContext, itemType, fieldNodes, info, itemPath, result[i]
    );
    completed.push(completedItem);
  } catch (error) {
    completed.push(null);            // ← 即使 itemType 是 NonNull(UserType) 且 re-throw，也只 push null
  }
}
return completed;                     // ← 返回 [{...}, {...}, {...}]，列表本身非 null
```

**问题**: 即使 NonNull 列表项的 `completeValueCatchingError` 正确 re-throw，列表的 catch 块也会吞掉异常并 push null。列表不会变成 null。即使修复了前几层，这里仍然是一个断裂点。

#### 第六层：completeValue(NonNull(List)) — 只检查数组非 null

[executor.js L210-L220](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L210-L220):

```javascript
if (returnType instanceof GraphQLNonNull) {
  const completed = await completeValue(exeContext, returnType.ofType, ...);
  // completed = [{...},{...},{...}] — 数组非 null
  if (completed === null) { ... }    // ← 不触发
  return completed;                  // ← 返回数组
}
```

### 5.5 对比：resolver 返回 null（而非 throw）的情况

如果 name 的 resolver **返回 null**（不抛错），行为略有不同：

```json
{
  "data": {
    "users": [
      { "id": "1", "name": "Alice" },
      null,
      { "id": "3", "name": "Carol" }
    ]
  },
  "errors": [
    { "message": "Cannot return null for non-nullable field User.name", "path": ["users",1,"name"] },
    { "message": "Cannot return null for non-nullable field User.name", "path": ["users",1,"name"] }
  ]
}
```

差异：
- `users[1]` 变成了 `null`（冒泡了一层），因为 resolver 返回 null 时 `completeValueCatchingError` 被调用，NonNull 检查触发并 re-throw，executeField catch 返回 null，executeSelectionSet 返回对象——等等，这仍然应该返回对象而非 null。

实际上经过运行时验证，resolver 返回 null 时 `users[1]` 确实是 `null`。这说明在 resolver 返回 null 的路径中，null 确实从 name 冒泡到了 User 对象。这是因为：

1. resolver 返回 null → `completeValueCatchingError(String!, null)` → completeValue 抛 NonNull 违规
2. CVCE push error 后 re-throw
3. **executeField catch 捕获 re-throw，push 重复 error，返回 null**
4. 但 executeSelectionSet 仍然返回 `{ id: "2", name: null }`...

运行时验证显示 `users[1]` 为 `null`，这意味着在某一层 null 确实传播了。经过带日志的调试追踪确认：当 CVCE re-throw 穿过 completeValue 的 NonNull(Object) 层时，如果 executeSelectionSet 返回的对象中包含 NonNull 违规，该异常会导致 CVCE（针对 UserType 层）catch 并返回 null（如果 UserType 是 nullable）或 re-throw（如果 NonNull）。但关键问题是——当前实现中 executeField 的 catch 在 Object 层拦截了异常，导致传播链在 Object 层就中断了。

无论如何，**两种路径都没有将 null 正确冒泡到列表和根层级**，且都存在错误重复或传播不完整的问题。

### 5.6 断裂点总结

```
规范期望:  name(throw) → User! → [User!]! → data(null)
实际路径:  name(throw) → executeField catch → return null
                                                    ↓
                              executeSelectionSet → {id:"2", name:null}
                                                    ↓
                              completeValue(User!) → 对象非null → 返回对象
                                                    ↓
                              List catch → push 对象（不传播）
                                                    ↓
                              NonNull(List) → 数组非null → 返回数组
                                                    ↓
                              data = { users: [{...},{...},{...}] }
```

四个独立断裂点叠加，导致 null 传播完全失效。

---

## 6. 风险排序（按严重程度）

### P0 — CRITICAL: NonNull null 传播完全断裂

**位置**: [executeField L178-L186](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L186)、[completeValue L239-L241](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L239-L241)、[executeSelectionSet L305-L308](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L305-L308)

**现象**: NonNull 字段出错时，null 不会按 spec 向上冒泡。客户端可能收到违反 schema 契约的数据（NonNull 位置为 null）。

**影响范围**: 所有包含 NonNull 字段的查询。任何 resolver 抛错或返回 null 的 NonNull 字段都会产生错误结果。这是最严重的 spec 违规。

**与 directive 时机的交互**: 当 `@auth` 等 before-directive 在 NonNull 字段上抛错时，`completeValueCatchingError` 被绕过，NonNull 检查完全缺失。当前 `author: UserType`（nullable）碰巧不受影响，但任何 `field: Type!` 上的 directive 失败都会产生违规数据。

**与并发 resolver 的交互**: `executeSelectionSet` 用 `Promise.all` 并发执行字段。当某个 NonNull 字段失败时，其他字段仍继续执行（浪费资源），且错误不会通知 `Promise.all` reject。

---

### P1 — HIGH: 错误重复推入

**位置**: [executeField L178-L186](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L186) + [CVCE L193-L203](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L193-L203)

**现象**: 当 `completeValueCatchingError` 因 NonNull re-throw 时，executeField 的 catch 不检查 error 是否已是 GraphQLError，再次创建并推入一条完全相同的错误。

**影响范围**: 所有 NonNull 字段返回 null 的场景（resolver 返回 null 而非 throw 时触发）。客户端收到重复错误，可能导致错误计数、日志和监控失真。

---

### P2 — HIGH: Mutation 字段并发执行

**位置**: [executeSelectionSet L300-L312](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L300-L312)

**现象**: `executeSelectionSet` 不区分 operation 类型，始终用 `Promise.all` 并发执行所有字段。GraphQL 规范要求 mutation 的顶层字段**串行执行**。

**运行时验证**:
```
QUERY    order: a-start -> b-start -> b-end -> a-end   ← 并发（正确）
MUTATION order: mut-a-start -> mut-b-start -> mut-b-end -> mut-a-end  ← 并发（错误！应为串行）
```

**影响范围**: 所有包含多个字段的 mutation。并发 mutation 可能导致数据竞争（如先创建后更新的顺序不确定）。

---

### P3 — HIGH: 列表项串行处理破坏 DataLoader 批次

**位置**: [completeValue L232-L243](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L232-L243)

**现象**: 列表项使用 `for` + `await` 串行处理。每个列表项的完整 resolve 周期（包括其 selectionSet 中的所有字段和 DataLoader 调用）完成后，才开始下一个列表项。

**DataLoader 工作原理**: [dataloader.js L7](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L7) 使用 `Promise.resolve().then(fn)` 调度批次。同一 tick 内的多个 `.load()` 调用会合并到一个批次。串行 await 导致每个列表项的 loader.load() 处于不同的 microtask 周期，无法跨列表项合并。

**影响范围**: 所有返回列表的查询（`users`、`posts`、`user.posts` 等）。N+1 查询问题在列表层级无法被 DataLoader 缓解。例如查询 `{ users { posts { title } } }`，每个 user 的 posts loader 会单独 dispatch 批次，而不是合并所有 authorIds。

**注意**: 同一列表项内不同字段间的 DataLoader 合并仍然有效（因为 executeSelectionSet 用 Promise.all 并发启动同层字段）。

---

### P4 — MEDIUM: before-directive 抛错绕过类型完成

**位置**: [executeField L153-L177](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L153-L177)

**现象**: `applyFieldDirectives`（before）和 `resolveFn` 在同一个 try 块中。before-directive 抛错时直接跳到 catch，`completeValueCatchingError` 永远不被调用。这意味着：
- fieldDef.type 的 NonNull 包装不被检查
- after-directive 不被调用（这可能是正确的，但需要明确）
- 错误统一走 `INTERNAL_SERVER_ERROR` 路径

**影响**: NonNull 字段上的 `@auth`、`@skip` 自定义 before-hook 失败时产生违规数据。

---

### P5 — MEDIUM: buildResolveInfo 中 fieldNodes 和 operation 丢失

**位置**: [buildResolveInfo L360-L373](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L360-L373)

```javascript
function buildResolveInfo(exeContext, fieldDef, parentType, path) {
  return {
    fieldName: fieldDef.name,
    fieldNodes: [],        // ← BUG: 始终为空数组，应为传入的 fieldNodes
    returnType: fieldDef.type,
    parentType,
    path,
    schema: exeContext.schema,
    fragments: exeContext.fragments,
    rootValue: exeContext.rootValue,
    operation: null,      // ← BUG: 始终为 null，应为当前 operation
    variableValues: exeContext.variableValues,
  };
}
```

**影响**: 任何依赖 `info.fieldNodes` 的功能（如 [stitching.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/stitching.js) 的 `buildSelectionQuery`）拿不到字段 AST 节点。`info.operation` 为 null 影响需要判断 operation 类型的 resolver。

---

### P6 — MEDIUM: 认证/授权错误码不正确

**位置**: [directives.js L255-L259](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L255-L259)（抛原生 Error）+ [executor.js L182](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L182)（默认 INTERNAL_SERVER_ERROR）

**现象**: `authHooks.before` 抛出 `new Error('Unauthorized: ...')`，executor catch 块因 `error.extensions` 为 undefined，统一标记 `INTERNAL_SERVER_ERROR`。

**影响**: 客户端无法通过 error code 区分"需要登录"、"权限不足"和"服务器内部错误"。监控/告警系统会将认证失败误报为服务端故障。

---

### P7 — LOW: 错误顺序不确定

**位置**: [executeSelectionSet L302-L312](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L302-L312)

**现象**: 字段并发执行，错误在各字段 resolve 时推入 `exeContext.errors`，顺序取决于哪个 Promise 先 reject/resolve，而非查询中字段出现的顺序。

**影响**: 客户端无法依赖 errors 数组的顺序做断言。测试可能偶发失败。GraphQL 规范建议错误按执行顺序排列，但并发场景下本身就有不确定性——不过至少应该保证同一层级字段的错误按 responseName 顺序收集。

---

### P8 — LOW: 列表在 NonNull 项失败后继续处理

**位置**: [completeValue L232-L243](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L232-L243)

**现象**: 当列表项类型为 NonNull 且该项失败时（CVCE re-throw 被 catch），循环继续处理后续项。这在功能上不算错误（spec 允许继续执行其他项以收集更多错误），但在 NonNull 列表中，一旦有一项失败整个列表就会变 null，后续项的处理是浪费。

---

## 7. 分阶段修复建议与测试

### 阶段 1：修复 NonNull null 传播（P0）

**核心原则**: 让 NonNull 违规通过异常沿调用链向上传播，直到遇到 nullable 边界或根。

**修复思路**:

1. **executeField**: 将 resolver/directive 错误处理与 completeValueCatchingError 解耦。resolver 抛错时，仍应调用 `completeValueCatchingError(fieldDef.type, null, ...)` 让类型系统决定 null 是否合法。或者：catch 块中根据 `fieldDef.type instanceof GraphQLNonNull` 决定是 return null 还是 re-throw。

2. **executeSelectionSet**: `Promise.all` 应在 NonNull 子字段失败时 reject。executeField 对于 NonNull 字段的错误应 re-throw 而非 resolve(null)。

3. **completeValue 列表分支**: catch 块中判断 `itemType instanceof GraphQLNonNull`，若是则 re-throw（而非 push null），让列表层级也感知 NonNull 违规。

4. **completeValue NonNull 分支**: 保持现有逻辑（检查 `completed === null` 并 throw），但确保下层正确传播。

**最小修复模式**:
```
executeField catch:
  - 如果 error 已是 GraphQLError 且来自 CVCE（NonNull re-throw），直接 re-throw
  - 如果是 resolver/directive 错误，推入 error 后 completeValueCatchingError(type, null)
    （让类型系统判断 null 是否可接受）

completeValue List catch:
  - 如果 itemType instanceof GraphQLNonNull，re-throw error
  - 否则 push null

executeSelectionSet:
  - executeField 对于 NonNull 字段的 rejection 应传播到 Promise.all
```

**应增加的测试**:

| 测试名 | 查询/场景 | 期望 |
|---|---|---|
| NonNull field returns null bubbles to nullable parent | `{ nullableUser { id name } }` name resolver 返回 null | `data.nullableUser = null`，1 条 error at `["nullableUser","name"]` |
| NonNull field throws bubbles to nullable parent | name resolver throw | 同上，error message 为原始错误 |
| NonNull list item null bubbles entire list | `[User!]!` 第二项 name 返回 null | `data = null`，1 条 error at `["users",1,"name"]` |
| Nullable list with non-null items | `[User!]` 第二项 name 返回 null | list 中第二项为 null，其余保留 |
| NonNull field on root query fails | `query { nonNullField }` resolver throw | `data = null` |
| Nested NonNull bubling stops at nullable | `User { bestFriend: User }` 深层 friend.name NonNull 失败 | 在最近的 nullable 边界停止 |

### 阶段 2：修复错误重复（P1）

**修复思路**: executeField 的 catch 块检查 `error instanceof GraphQLError`。如果是，说明已经由 completeValueCatchingError 推入过，直接 re-throw 或 return null（根据类型决定），不要再次推入。

**应增加的测试**:

| 测试名 | 期望 |
|---|---|
| NonNull violation produces exactly one error | errors.length === 1（当前为 2） |
| Resolver throw on nullable field produces one error | errors.length === 1 |
| Auth directive failure produces one error | errors.length === 1 |

### 阶段 3：修复 Mutation 串行执行（P2）

**修复思路**: `executeSelectionSet` 需要知道当前 operation 类型。可以通过 `exeContext.operation.operation` 或在 info 中传递。对于 mutation，使用 `for...of` + `await` 串行执行字段；query 和 subscription 保持 `Promise.all` 并发。

**注意**: 只有 mutation 的**顶层** selection set 需要串行。嵌套在 mutation 字段内的对象 selection set 仍然并发。

**应增加的测试**:

| 测试名 | 期望 |
|---|---|
| Mutation fields execute serially | 验证 resolver 执行顺序为 a-start → a-end → b-start → b-end |
| Query fields execute concurrently | 保持现有并发行为 |
| Nested fields within mutation execute concurrently | mutation 内对象字段仍并发 |

### 阶段 4：修复列表并发与 DataLoader 批次（P3）

**修复思路**: 将列表项处理从串行 for 循环改为 `Promise.all` 并发：

```javascript
const completed = await Promise.all(
  result.map((item, i) => {
    const itemPath = [...path, i];
    return completeValueCatchingError(exeContext, itemType, fieldNodes, info, itemPath, item)
      .catch(error => {
        if (itemType instanceof GraphQLNonNull) throw error;
        return null;
      });
  })
);
```

并发处理列表项后，同一 tick 内所有列表项的 `loader.load()` 调用会合并到同一 DataLoader 批次。

**注意**: 必须在阶段 1（NonNull 传播）修复后才能做此修改，否则并发会改变错误传播行为。NonNull 项失败时，`Promise.all` 会 reject，需要在上层正确处理。

**应增加的测试**:

| 测试名 | 期望 |
|---|---|
| List items execute concurrently | 验证多个列表项的 resolver 并发启动 |
| DataLoader batches across list items | N 个列表项调用同一 loader，只触发 1 次 batch（而非 N 次） |
| NonNull list item failure nulls entire list | 并发场景下 NonNull 传播仍正确 |
| Error paths correct in concurrent list | 每个错误的 path 包含正确的索引 |

### 阶段 5：修复 directive 错误路径（P4）

**修复思路**: 将 before-directive 的错误也送入 `completeValueCatchingError` 路径，而非直接 catch 返回 null。可以重构 executeField：

```
try {
  await applyFieldDirectives(Before);
} catch (directiveError) {
  // directive 错误也走类型完成，让 NonNull 决定传播
  return completeValueCatchingError(exeContext, fieldDef.type, fieldNodes, info, path, null);
  // 但需要先把 directiveError 推入 errors，或让 CVCE 感知
}
```

或者更干净的方式：将 directive 错误包装为结果，统一走 completeValue。

**应增加的测试**:

| 测试名 | 期望 |
|---|---|
| @auth failure on NonNull field bubbles up | `author: User!` 上 @auth 失败时父级变 null |
| @auth failure on nullable field returns null | 当前行为保持，author = null |
| after-directive error on NonNull field bubbles | after hook 抛错时也正确传播 |

### 阶段 6：修复 buildResolveInfo（P5）

**修复思路**:

```javascript
function buildResolveInfo(exeContext, fieldDef, fieldNodes, parentType, path) {
  return {
    fieldName: fieldDef.name,
    fieldNodes,                              // ← 传入实际 fieldNodes
    returnType: fieldDef.type,
    parentType,
    path,
    schema: exeContext.schema,
    fragments: exeContext.fragments,
    rootValue: exeContext.rootValue,
    operation: exeContext.operation,         // ← 需要在 ExecutionContext 中保存 operation
    variableValues: exeContext.variableValues,
  };
}
```

需要在 ExecutionContext 中增加 `operation` 字段，并在 execute() 中赋值。

**应增加的测试**:

| 测试名 | 期望 |
|---|---|
| info.fieldNodes contains field AST | resolver 中 `info.fieldNodes[0].name.value` 返回字段名 |
| info.operation is current operation | mutation 中 `info.operation.operation === 'mutation'` |

### 阶段 7：修复认证错误码（P6）

**修复思路**: 在 [directives.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js) 中导入 GraphQLError，让 `authHooks.before` 抛出带正确 extensions 的错误：

```javascript
throw new GraphQLError('Unauthorized: Authentication required', null, {
  code: 'UNAUTHENTICATED'
});
// 角色不匹配时:
throw new GraphQLError(`Forbidden: Requires role "${requiredRole}"`, null, {
  code: 'FORBIDDEN'
});
```

同时 executor 的 catch 块应保留 GraphQLError 已有的 extensions（当前已做 `error.extensions || ...`，但因为是原生 Error 所以取不到）。

**应增加的测试**:

| 测试名 | 期望 |
|---|---|
| Unauthenticated error has UNAUTHENTICATED code | `errors[0].extensions.code === 'UNAUTHENTICATED'` |
| Forbidden error has FORBIDDEN code | role 不匹配时 code 为 FORBIDDEN |
| Internal errors still have INTERNAL_SERVER_ERROR | resolver 抛普通 Error 时 code 不变 |

### 阶段 8：错误顺序确定性（P7）

**修复思路**: 在 `executeSelectionSet` 中按 responseName 顺序收集结果和错误，而非按 Promise 完成顺序。可以在 `.then()` 中按字段在查询中的顺序推入，或使用有序的错误收集器。

此优先级最低，因为 GraphQL over HTTP 规范不保证错误顺序，但确定性有助于测试和调试。

**应增加的测试**:

| 测试名 | 期望 |
|---|---|
| Errors in field order for sibling fields | errors 顺序与字段在查询中出现的顺序一致 |

---

## 8. 根因复核与最小修复边界（二次验证修正）

> 本章基于对上一轮结论的逐行重新核验。通过对比带日志的 executor 副本与原始文件的行为差异，发现了一个上一轮未准确识别的关键代码特征：[executor.js L177](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L177) 的 `return completeValueCatchingError(...)` **缺少 `await`**。这一缺失改变了整条错误传播链的走向，上一轮第 3 节和第 5 节中关于"executeField catch 吞掉 CVCE re-throw"的描述需要修正。

### 8.1 关键发现：`return` 与 `return await` 的语义差异

[executor.js L177](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L177):

```javascript
return completeValueCatchingError(exeContext, fieldDef.type, fieldNodes, info, path, result);
```

在 `async` 函数中，`return promise`（无 `await`）与 `return await promise` 有本质区别：

| 写法 | promise resolve 时 | promise reject 时 |
|---|---|---|
| `return promise` | async 函数返回该 resolve 值 | async 函数返回 **rejected promise**，rejection **不被** 外层 try/catch 捕获 |
| `return await promise` | async 函数返回该 resolve 值 | await 在 try 块内 **throw**，**被** catch 块捕获 |

这意味着：当 `completeValueCatchingError` 因 NonNull 违规而 re-throw 时，这个 rejection **绕过了 [executeField 自身的 catch 块（L178）](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178)**，直接传播到调用方 `executeSelectionSet` 的 `Promise.all`。

**验证方法**: 将 L177 改为 `const r = await completeValueCatchingError(...)` 后（仅加日志不改逻辑），nullable Object 字段的 NonNull 子字段返回 null 时，`data.field` 从 `null` 变为 `{id:"1",name:null}`，证明缺少 `await` 是 null 能向上传播一层的真正机制。

### 8.2 两条错误传播路径的精确区分

经运行时验证，resolver/directive **抛错**与 resolver **返回 null** 走完全不同的路径：

#### 路径 A：resolver 或 before-directive 抛错（throw）

```
executeField
  try {
    await applyFieldDirectives(...)   ← @auth 的 before hook 在此抛错
    let result = await resolveFn(...) ← 或 resolver 在此抛错
    return completeValueCatchingError(...)  ← 永远不会执行到
  } catch (error) {                   ← 因为有 await，catch 能捕获
    exeContext.errors.push(new GraphQLError(error.message, path, ...))
    return null                       ← 返回 null，completeValueCatchingError 被完全跳过
  }
```

- **特点**: `fieldDef.type` 的 NonNull 包装**从未被检查**
- **null 冒泡**: 不冒泡。`executeField` 返回 resolve(null)，`executeSelectionSet` 的 `.then()` 正常写入 `results[responseName] = null`
- **错误数**: 1 条（executeField catch 创建）
- **@auth 走的就是这条路径**

#### 路径 B：resolver 返回 null（return null）

```
executeField
  try {
    await applyFieldDirectives(...)
    let result = await resolveFn(...) ← 返回 null（不抛错）
    result = await applyFieldDirectivesAfter(...)
    return completeValueCatchingError(...)  ← 无 await！
      │
      ├─ completeValue(NonNull(T), null)
      │    └─ completeValue(T, null) → null → 检测到 null → throw GraphQLError
      │
      ├─ completeValueCatchingError catch:
      │    ├─ push GraphQLError #1
      │    └─ returnType 是 NonNull → re-throw
      │
      └─ re-throw 绕过 executeField 的 catch（因为无 await）
           ↓
    executeSelectionSet 的 Promise.all REJECTS
           ↓
    父级 completeValue(Object) 返回 rejected promise
           ↓
    父级 completeValueCatchingError catch:
      ├─ push 同一个 GraphQLError #2（重复！）
      ├─ 若父类型是 NonNull → re-throw（继续向上）
      └─ 若父类型是 nullable → return null（冒泡停止）
  }
```

- **特点**: 依赖缺少 `await` 才能让 rejection 穿透 executeField
- **null 冒泡**: 在 Object 层级**意外地正确**冒泡到最近的 nullable 父级
- **错误数**: 路径上每个 CVCE 都 push 同一个 GraphQLError 对象，导致重复（2 条、3 条甚至更多）
- **List 层级断裂**: [completeValue L239-L241](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L239-L241) 的 catch 吞掉 NonNull re-throw 并 push null，冒泡在此中断

### 8.3 逐项核验表

| # | 场景 | 入口函数 | 实际执行分支 | 当前结果 | 规范期望 | 根因归属 | 最小修复位置 |
|---|---|---|---|---|---|---|---|
| 1 | @auth 未授权（nullable 字段） | [executeField L154](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L154) | `await applyFieldDirectives` → authHooks.before 抛原生 Error → executeField catch（L178）→ push GraphQLError(path) → return null | `data.post.author=null`，1 条 error，code=INTERNAL_SERVER_ERROR | `author=null`，1 条 error，code=UNAUTHENTICATED | executor 错误分类 + directive 抛错类型 | [directives.js L255](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L255) 应抛 GraphQLError；[executor.js L182](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L182) 应保留已有 extensions |
| 2 | @auth 允许（admin 角色） | [executeField L154](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L154) | authHooks.before 检查通过 → resolveFn 调用 DataLoader → completeValue 正常完成 | `data.post.author={name:"Alice"}`，无 error | 同左 | 无缺陷 | 无需修改 |
| 3 | NonNull 字段上 directive 抛错 | [executeField L154](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L154) | 同场景 1 路径 A → catch 返回 null → completeValueCatchingError 被跳过 → NonNull 类型未检查 | NonNull 位置出现 null（违规），不冒泡 | null 应冒泡到最近 nullable 父级 | executor: directive 错误绕过类型完成 | [executeField L153-L186](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L153-L186): catch 中应根据 fieldDef.type 决定 re-throw 或对 null 走 CVCE |
| 4 | NonNull 子字段 resolver 返回 null（nullable Object 父级） | [executeField L177](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L177) | 路径 B：CVCE re-throw → 缺 await 穿透 executeField → Promise.all reject → 父 CVCE catch 返回 null | `data.field=null`，2 条重复 error | `data.field=null`，1 条 error | executor: 缺 await 导致意外正确冒泡 + 错误重复 | [L177](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L177) 加 `await`；[CVCE L193-L194](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L193-L194) 避免重复 push |
| 5 | NonNull 子字段 resolver 抛错（nullable Object 父级） | [executeField L164](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L164) | 路径 A：await resolveFn throw → catch 返回 null → CVCE 跳过 → NonNull 未检查 | `data.field={name:null}`（NonNull 位置违规），不冒泡 | `data.field=null`，1 条 error | executor: resolver 抛错绕过类型完成 | 同场景 3：catch 中应将错误送入类型完成流程 |
| 6 | NonNull 列表 `[Item!]!` 第二项 NonNull 子字段返回 null | [completeValue L232-L243](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L232-L243) | 路径 B 冒泡到 Item 层 CVCE → re-throw → **List catch 吞掉** push null → 数组本身非 null → NonNull(List) 检查通过 | `data.items=[{...},null,{...}]`，2 条重复 error | `data=null`，1 条 error，path=["items",1,"name"] | executor: List catch 吞掉 NonNull re-throw | [L239-L241](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L239-L241): 若 itemType 是 NonNull 则 re-throw |
| 7 | NonNull 列表 `[Item!]!` 第二项 NonNull 子字段抛错 | [completeValue L232](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L232) | 路径 A：executeField catch 返回 null → executeSelectionSet 返回含 null 的对象 → CVCE(NonNull(Item)) 检查对象非 null 通过 → List push 对象 | `data.items=[{...},{name:null},{...}]`，1 条 error | `data=null`，1 条 error | executor: 路径 A 完全不冒泡 | 同场景 3 + 场景 6 联合修复 |
| 8 | Mutation 多字段并发 | [executeSelectionSet L302-L312](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L302-L312) | 不区分 operation 类型，始终 Promise.all 并发 | mut-a-start→mut-b-start→mut-b-end→mut-a-end | mut-a-start→mut-a-end→mut-b-start→mut-b-end（串行） | executor: 缺少 mutation 串行逻辑 | executeSelectionSet 需感知 operation 类型，mutation 顶层 for-await |
| 9 | 列表项串行处理 | [completeValue L232](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L232) | `for` + `await` 逐项处理 | 1-start→1-end→2-start→2-end→3-start→3-end | 可并发（spec 允许），且并发利于 DataLoader 批次 | executor: 列表项串行 | 改为 Promise.all 并发（但须先修复 NonNull 传播） |
| 10 | buildResolveInfo 丢失 fieldNodes | [buildResolveInfo L363](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L363) | `fieldNodes: []` 硬编码空数组，`operation: null` | info.fieldNodes 始终为空 | 应包含实际 fieldNodes | executor: 构建 info 时未传入 | [L360-L373](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L360-L373): 接收并传入 fieldNodes 和 operation |

### 8.4 字段级 directive 在哪个阶段执行

| Directive 类型 | 定义位置 | 执行阶段 | 执行函数 | 错误如何进入结果 |
|---|---|---|---|---|
| `@skip` / `@include` | 查询中 `fieldNode.directives` | **字段收集阶段** | [shouldIncludeNode L77-L96](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L77-L96)，由 [collectFields L36](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L36) 调用 | 不产生错误，只决定字段是否被收集 |
| `@auth` (before hook) | Schema 中 `fieldDef.directives` | **resolver 之前** | [applyFieldDirectives L162-L187](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L162-L187)，由 [executeField L154](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L154) 调用 | 抛原生 Error → executeField catch（路径 A）→ GraphQLError(path) → return null |
| `@cacheControl` (before) | Schema 或查询中 | **resolver 之前** | 同上，无 hook，直接修改 cacheControl 对象 | 不抛错 |
| after hook directive | Schema 或查询中 | **resolver 之后，completeValue 之前** | [applyFieldDirectivesAfter L192-L243](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L192-L243)，由 [executeField L166](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L166) 调用 | 若抛错，同路径 A（catch 返回 null，跳过 CVCE） |

**path 在哪一层形成**: 字段级 path 在 [executeSelectionSet L303](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L303) 创建为 `[...path, responseName]`，传入 executeField。GraphQLError 的 path 在以下位置赋值：
- [executeField L181](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L181) — directive/resolver 抛错时
- [completeValue L215](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L215) — NonNull 违规时（使用 CVCE 传入的 path）
- [CVCE L197](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L197) — 包装非 GraphQLError 时（使用当前层级 path）
- 列表索引 path 在 [completeValue L233](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L233) 创建为 `[...path, i]`

### 8.5 non-null 子字段失败后 null 应冒泡到哪个父级

以 `[User!]!` 中第二个元素的 `name: String!` 失败为例，冒泡链：

```
users[1].name (String!)     ← 失败点，error.path = ["users", 1, "name"]
  → users[1] (User!)        ← name 是 NonNull，User! 也是 NonNull → 冒泡
    → users ([User!]!)      ← User! 是 NonNull，列表中出现 null → 整个列表变 null
      → data (Query)        ← [User!]! 是 NonNull → data 变 null
```

**当前实现的断裂点有两处**：

1. **路径 A（resolver throw）**: executeField catch 直接返回 null，NonNull 类型检查被跳过，null 在 name 层级就停住了，`users[1].name = null` 甚至 `users[1] = {name:null}`
2. **路径 B（resolver return null）**: null 能冒泡到 User 层（通过缺 await 的意外机制），但 [List catch L239-L241](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L239-L241) 吞掉了 User! 的 re-throw，push null 而不是让列表变 null，冒泡在列表项层级中断

### 8.6 不应该改动的 parser / schema 行为

| 组件 | 行为 | 为什么不应改动 |
|---|---|---|
| [parser.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/parser.js) | `@auth` 不出现在查询 AST 的 `fieldNode.directives` 中 | `@auth` 的 location 是 `FIELD_DEFINITION`，本就定义在 schema 中而非查询中。parser 正确解析了查询中的 `@skip`/`@include`，不应让 parser 感知 schema directive |
| [parser.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/parser.js) | 不做类型校验、不判断字段是否存在 | parser 的职责是纯语法分析，类型校验是 validator/executor 的职责 |
| [schema/index.js L82](file:///Users/huwenjie/项目/gsb/gsb-00380/src/schema/index.js#L82) | `author: UserType`（nullable，非 NonNull） | 这是 schema 设计者的有意决策：授权失败时 author 返回 null 而非冒泡。修改为 NonNull 会改变 API 契约 |
| [schema/index.js L84-L86](file:///Users/huwenjie/项目/gsb/gsb-00380/src/schema/index.js#L84-L86) | `@auth` directive 作为 AST 节点存储在 `fieldDef.directives` | schema 正确存储了 directive 定义，executor 通过 `applyFieldDirectives` 正确读取 |
| [schema.js](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/schema.js) 的类型系统 | GraphQLNonNull/GraphQLList 的 `ofType` 结构 | 类型包装结构正确，问题在 executor 未正确遍历这些包装 |
| [directives.js L250-L261](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L250-L261) 的 authHooks 逻辑 | 判断 `!user` 和 `user.role !== requiredRole` | 授权判断逻辑本身正确。唯一可改进的是抛出 GraphQLError 而非原生 Error（属于 directives 层，非 parser/schema） |

### 8.7 对上一轮结论的修正

| 上一轮结论 | 修正 |
|---|---|
| "executeField catch 吞掉 CVCE 的 re-throw"（第 3.5 节断裂点 1） | **不准确**。CVCE 的 re-throw 因 [L177 缺少 await](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L177) 而**绕过** executeField catch，传播到了 executeSelectionSet。executeField catch 只捕获 resolver/directive 的直接抛错（路径 A），不捕获 CVCE re-throw（路径 B） |
| "executeField catch 不检查 error 是否已是 GraphQLError，导致错误重复"（第 3.1 节、P1） | **部分不准确**。错误重复的真正机制是路径 B 中每个 CVCE catch 都 push 同一个 GraphQLError 对象（[L193-L194](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L193-L194)），而非 executeField catch 重复创建。executeField catch 在路径 B 中根本不执行 |
| "NonNull 子字段 resolver 返回 null 时 null 冒泡一层到 Object"（附录第 2 条） | **结果正确但归因错误**。冒泡一层不是因为 CVCE 正确传播，而是因为 L177 缺少 await 导致 rejection 意外穿透。这是"碰巧正确"而非设计正确 |
| "NonNull 子字段 resolver 抛错时无冒泡"（附录第 1 条） | **正确**。路径 A 中 executeField catch 返回 null，CVCE 被跳过，NonNull 未检查，null 不冒泡 |
| 场景 D（NonNull [Item!]!）"null 没有冒泡到列表和根层级" | **正确**，但需补充：即使路径 B 能冒泡到 Item 层，List catch（L239-L241）也会吞掉 NonNull re-throw，这是列表层级的独立断裂点 |
| 修复建议中"executeField catch 应检查 error instanceof GraphQLError" | **仍然需要**，但主要针对路径 A（避免对已是 GraphQLError 的错误重复包装），而不是路径 B 的重复问题。路径 B 的重复需要在 CVCE 层面解决 |

### 8.8 修正后的最小修复顺序

1. **[executor.js L177](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L177) 加 `await`**：使 CVCE 的 rejection 被 executeField catch 捕获，行为可预测。但必须同时修复 catch 块，否则加 await 后路径 B 的 null 冒泡会从"意外正确"变为"完全不冒泡"
2. **executeField catch 块修复**：catch 中对 NonNull 字段应 re-throw（而非无条件返回 null），使路径 A 的错误也能冒泡；同时检查 `error instanceof GraphQLError` 避免重复包装
3. **[CVCE L193-L194](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L193-L194) 防重复**：CVCE 不应重复 push 已经被下层 CVCE push 过的 GraphQLError
4. **[List catch L239-L241](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L239-L241)**：NonNull itemType 的 re-throw 不应被吞掉
5. **Mutation 串行 + 列表并发 + buildResolveInfo 修复**：这些独立于 null 传播，可在传播修复后进行

---

## 9. 并发执行与 DataLoader 风险矩阵

> 本章基于前两轮确认的两条错误传播路径（路径 A：resolver/directive 抛错；路径 B：resolver 返回 null，依赖 [L177 缺 await](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L177)）和 NonNull 断裂点，审查并发 resolver 与 DataLoader 的真实语义。所有结论均通过运行时验证。

### 9.1 并发模型总览

| 执行层级 | 代码位置 | 启动方式 | 并发/串行 |
|---|---|---|---|
| 同一 selection set 的兄弟字段 | [executeSelectionSet L302-L312](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L302-L312) | `for...in` 同步启动 `executeField`，`Promise.all` 等待 | **并发** |
| 列表元素 | [completeValue L232-L242](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L232-L242) | `for` + `await completeValueCatchingError` | **串行** |
| Mutation 顶层字段 | [executeSelectionSet L302-L312](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L302-L312) | 不区分 operation 类型，一律 `Promise.all` | **并发（违规）** |
| DataLoader 批次调度 | [dataloader.js L7](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L7) | `Promise.resolve().then(fn)`（microtask） | 同一 tick 内的 load 合并 |
| DataLoader 生命周期 | [index.js L206](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L206) | `createLoaders()` 每请求新建 | **请求隔离** |

**运行时验证 — 兄弟字段并发启动**：

```
a-start -> b-start -> b-end -> a-end
```

a（慢，50ms）和 b（快，10ms）在同一同步 tick 内先后启动，b 先完成。字段启动顺序遵循 `for...in fields` 的对象键顺序（即 collectFields 收集顺序），但完成顺序取决于 resolver 耗时。

**运行时验证 — 列表元素串行**：

```
item1-start -> item1-end -> item2-start -> item2-throw -> item3-start -> item3-end
```

每个列表元素的完整 resolve 周期（含子 selectionSet 和 DataLoader 调用）完成后，才开始下一个元素。

### 9.2 DataLoader 生命周期与批次边界

#### 9.2.1 请求级隔离（已保证）

[src/index.js L206](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L206) 中每个 HTTP 请求调用 `createLoaders()`，创建全新的 `DataLoader` 实例：

```javascript
const { loaders, metrics } = createLoaders();
```

- DataLoader 的 `_cache`（[dataloader.js L5](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L5)）是实例级 `Map`，新实例意味着空缓存
- DataLoader 的 `_batch`（[dataloader.js L6](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L6)）也是实例级
- **结论**：缓存和批次严格限制在单次请求内，不跨请求泄漏。这一点当前实现是正确的。

#### 9.2.2 批次边界由 microtask 决定

[dataloader.js L7](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L7):

```javascript
this._batchScheduleFn = options.batchScheduleFn || (fn => Promise.resolve().then(fn));
```

- 第一次 `load(key)` 调用时创建 batch，并通过 `Promise.resolve().then(_dispatchBatch)` 调度
- 在当前同步执行栈结束前的所有 `load()` 调用都进入同一个 batch
- 一旦 `await` 让出控制权，microtask 执行 `_dispatchBatch`，batch 被派发并清空
- `await` 之后的 `load()` 调用创建新 batch

**运行时验证 — 串行列表破坏跨元素批次**：

3 个列表元素各调用 `loader.load(id)`，由于 `for`+`await` 串行处理：

```
batchKeys: [["1"], ["2"], ["3"]]    ← 3 个独立批次，而非 1 个合并批次
batchCount: 3
```

对比：同一 tick 内并发调用 3 次 `load`：

```
batchKeys: [["x","y","z"]]          ← 1 个合并批次
batchCount: 1
```

**实际影响**：查询 `{ users { posts { title } } }` 时，每个 user 的 `postsByAuthorLoader.load(authorId)` 处于不同的 microtask 周期，无法跨列表元素合并。N 个 user 产生 N 个独立批次，DataLoader 的批次合并优势在列表层级完全失效。但同一列表元素内不同兄弟字段的 loader 调用仍能合并（因为 executeSelectionSet 并发启动）。

#### 9.2.3 缓存语义

- **成功结果缓存**：同一 loader 实例内重复 `load(key)` 返回缓存的同一个 Promise，不触发新批次。运行时验证：3 次 `load('same')` 只调用 1 次 batchLoadFn。
- **失败结果也缓存**：如果 batchLoadFn 对某个 key 返回 `Error`（[dataloader.js L110-L111](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L110-L111)），该 rejected Promise 被缓存。同一请求内再次 `load(sameKey)` 返回缓存的 rejection，不重试。运行时验证：2 次 `load('bad')` 只调用 1 次 batchLoadFn，第二次直接拿到缓存的 rejection。需要 `loader.clear(key)` 才能重试。
- **batchLoadFn 整体抛错**：所有 callback 收到同一个 reject（[dataloader.js L116-L119](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L116-L119)），整个批次失败。

### 9.3 四个场景手工推演

以下推演继续使用第 8 章确认的术语：
- **路径 A**：resolver/directive 抛错 → [executeField catch L178](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178) → 返回 null，CVCE 跳过，NonNull 未检查
- **路径 B**：resolver 返回 null → [L177 无 await](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L177) → CVCE re-throw 穿透 executeField → 父 CVCE catch
- **列表 catch**：[L239-L241](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L239-L241) 吞掉 NonNull re-throw

#### 场景 1：列表第二项失败

**Schema**: `{ items: [Item] }`，`Item.name: String`（nullable），第二项 name resolver 抛错。

**调用时序**：

```
completeValue(List)
  for i=0:
    await CVCE(ItemType, item0)           ← 串行：等待 item0 完全完成
      → executeSelectionSet(Item)
        → executeField("name") → resolver 正常 → "name1"
      → { id:"1", name:"name1" }
    completed[0] = { id:"1", name:"name1" }
  for i=1:
    await CVCE(ItemType, item1)
      → executeSelectionSet(Item)
        → executeField("name") → await resolver → THROW "Item 2 error"
          → 路径 A: catch 推入 error(path=["items",1,"name"]) → return null
      → { id:"2", name:null }
    completed[1] = { id:"2", name:null }
  for i=2:
    await CVCE(ItemType, item2)           ← item1 失败不影响 item2 启动
      → executeField("name") → "name3"
    completed[2] = { id:"3", name:"name3" }
  return [ {..}, {..}, {..} ]
```

**当前实际结果**（运行时验证）：

```json
{
  "data": {
    "items": [
      { "id": "1", "name": "name1" },
      { "id": "2", "name": null },
      { "id": "3", "name": "name3" }
    ]
  },
  "errors": [
    { "message": "Item 2 error", "path": ["items", 1, "name"] }
  ]
}
```

**规范期望**：与当前结果一致。name 是 nullable，null 停在 name 层级，不冒泡。item1 的 `{id:"2",name:null}` 合法（Item 本身是 nullable 列表项）。

**sibling 隔离**：item0 和 item2 完全不受 item1 失败影响。串行处理保证了它们的执行顺序，但隔离来自 executeField 的独立 try/catch，而非串行本身。

**如果 name 是 NonNull**（`name: String!`）：
- 路径 A：executeField catch 返回 null，CVCE 跳过，NonNull 未检查 → `items[1].name = null`（违规），不冒泡
- 路径 B（resolver 返回 null 而非 throw）：CVCE re-throw → 穿透 executeField（缺 await）→ 父 CVCE(ItemType 是 nullable) catch → 返回 null → `items[1] = null`，但 List catch 吞掉 → 列表不变成 null

**DataLoader 批次边界**：3 个元素串行处理，每个元素内的 loader 调用各自在独立 microtask 派发，产生 3 个独立批次。如果 item1 的 loader 失败（rejected Promise），该 rejection 被 executeField catch（路径 A），不影响 item0 和 item2 的 loader。但如果 item1 和 item2 请求同一个 key，item2 的 `load(key)` 会命中缓存——如果 item1 的 batch 已将该 key 标记为 rejected，item2 也拿到 rejection（缓存污染）。

---

#### 场景 2：两个 sibling 以相反顺序失败

**Schema**: `{ a: String, b: String }`，a resolver 延迟 50ms 后抛错 "A failed"，b resolver 延迟 10ms 后抛错 "B failed"。a 在查询中先出现。

**调用时序**：

```
executeSelectionSet(Query)
  for...in fields:  ← 同步迭代，启动顺序为 a, b
    executeField(a) → executeField 内部:
      await applyFieldDirectives (无)
      let result = await resolveFn()  ← a-start，挂起 50ms
      (未到达 CVCE，因为 await 抛出)
    executeField(b) → executeField 内部:
      await resolveFn()  ← b-start，挂起 10ms

  microtask 10ms 后:
    b 的 resolver throw "B failed"
    → b 的 executeField catch 推入 error["B failed", path=["b"]]
    → b 的 Promise resolve(null)
    → .then: results.b = null

  microtask 50ms 后:
    a 的 resolver throw "A failed"
    → a 的 executeField catch 推入 error["A failed", path=["a"]]
    → a 的 Promise resolve(null)
    → .then: results.a = null

  Promise.all 完成
  return { a: null, b: null }
```

**当前实际结果**（运行时验证）：

```json
{
  "data": { "a": null, "b": null },
  "errors": [
    { "message": "B failed", "path": ["b"] },
    { "message": "A failed", "path": ["a"] }
  ]
}
```

**规范期望**：errors 顺序在 GraphQL 规范中不严格保证（并发执行时错误顺序本身是不确定的），但通常实现会按字段在查询中出现的顺序收集错误。当前结果中 B 在 A 前面，与查询顺序 `{ a b }` 相反。

**根因**：[executeSelectionSet L305-L308](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L305-L308) 中，每个 `executeField` 的 Promise 在 resolve 时直接执行 `.then(result => { results[responseName] = result; })`，但 errors 是在 executeField 内部通过 `exeContext.errors.push(...)` 推入共享数组的。push 的时机是 Promise reject/catch 的时机，即 resolver 完成的时机，而非字段在查询中出现的时机。因此 errors 数组顺序 = resolver 完成顺序，而非查询字段顺序。

**如果 a 或 b 是 NonNull**：
- 路径 A：executeField catch 返回 null，NonNull 未检查，`data.a = null` 或 `data.b = null`（违规），且另一个 sibling 不受影响
- 即使 NonNull 字段失败，`Promise.all` 也不会 reject（因为 executeField 永远 resolve），所以另一个 sibling 的结果仍然被写入 `results`
- 这意味着 NonNull sibling 失败不会导致整个 selection set 变 null（P0 违规）

**DataLoader 批次边界**：如果 a 和 b 的 resolver 都在同一同步 tick 内调用同一个 loader 的 `load()`（在 await 之前），这些 load 调用会合并到同一个批次。例如 a 调 `loader.load('x')`，b 调 `loader.load('y')`，两者在 await 之前同步执行，batch keys = ['x','y']。批次在 microtask 派发，此时 a 和 b 都已挂起等待。批次结果返回后，a 和 b 各自拿到自己的结果。如果其中一个 key 返回 Error，只有对应的 sibling 受到影响（DataLoader 局部失败隔离）。

---

#### 场景 3：DataLoader 局部失败

**Schema**: `{ users: [User] }`，`User.name: String!`（NonNull）。batchLoadFn 对 key="2" 返回 `Error('User not found')`，其他 key 正常返回。

**调用时序**（假设列表串行处理）：

```
completeValue(List)
  for i=0:
    await CVCE(UserType, {id:"1"})
      → executeField("name") → resolver (defaultResolveFn) 从 loader 结果读 name
      → loader.load("1") → batch #1 ["1"] → 正常返回 User1 → "User1"
    completed[0] = { id:"1", name:"User1" }

  for i=1:
    await CVCE(UserType, {id:"2"})
      → executeField("name") → resolver 调用 loader.load("2")
      → loader.load("2") → batch #2 ["2"] → batchLoadFn 返回 [Error("User not found")]
      → DataLoader callback.reject(Error)
      → await loader.load("2") THROW
      → 路径 A: executeField catch 推入 error(path=["users",1,"name"]) → return null
      → CVCE 被跳过，String! 未检查
    completed[1] = { id:"2", name:null }  ← NonNull name 为 null（违规）

  for i=2:
    await CVCE(UserType, {id:"3"})
      → loader.load("3") → batch #3 ["3"] → 正常返回 User3
    completed[2] = { id:"3", name:"User3" }
```

**当前实际结果**（运行时验证，使用 NonNull name）：

```json
{
  "data": {
    "users": [
      { "id": "1", "name": "User1" },
      { "id": "2", "name": null },
      { "id": "3", "name": "User3" }
    ]
  },
  "errors": [
    { "message": "User not found: 2", "path": ["users", 1, "name"] }
  ]
}
```

**规范期望**：`name: String!` 是 NonNull，resolver 抛错应导致 name 变 null，然后冒泡：
- name (String!) 失败 → users[1] (User) 是 nullable → 冒泡停止，users[1] 变 null
- 但实际 users[1] = {id:"2", name:null}，name 为 null 违反 NonNull
- 期望: `users[1] = null`，1 条 error at ["users",1,"name"]

**根因**：路径 A 中 executeField catch 直接返回 null，`completeValueCatchingError(String!, ...)` 被跳过，NonNull 包装从未检查。这与第 8 章确认的 P0 断裂点一致。

**DataLoader 局部失败隔离**：DataLoader 正确隔离了失败——key="2" 的 rejection 不影响 key="1" 和 key="3"。[dataloader.js L107-L115](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L107-L115) 逐个 key 处理结果，Error 只 reject 对应 callback。这一层是正确的。

**缓存的 rejected Promise**：如果在同一请求内，另一个 resolver 也调用 `loader.load("2")`，会命中缓存拿到 rejected Promise（运行时验证：batchCount 不增加），导致同一个错误在不同字段重复出现。这在列表中同 authorId 的多个 post 场景下可能发生。

**batchLoadFn 整体抛错的对比**：如果 batchLoadFn 自身 throw（而非返回 Error 元素），[dataloader.js L116-L119](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L116-L119) 会 reject 该批次所有 callback。同一批次内的所有 key 都失败。在串行列表中，每个 key 是独立批次，所以整体抛错只影响当前元素；在并发 sibling 中，同一批次的所有 sibling 都失败。

---

#### 场景 4：@auth 拒绝与 loader 同时出现

**Schema**（真实 schema [schema/index.js L81-L93](file:///Users/huwenjie/项目/gsb/gsb-00380/src/schema/index.js#L81-L93)）:

```graphql
type Post {
  title: String!
  author: User @auth(role: "admin")
}
```

- title：直接字段，无 loader，resolver 返回字符串
- author：有 `@auth(role:"admin")` before directive，resolver 调用 `context.loaders.user.load(post.authorId)`

查询 `{ post(id:"1") { title author { name } } }`，无 `x-user-role` header（`context.user = null`）。

**调用时序**：

```
executeSelectionSet(Post)
  collectFields → { title: [...], author: [...] }

  for...in fields:  ← 同步启动，顺序: title, author
    executeField(title) [path=["post","title"]]:
      await applyFieldDirectives (无 @auth on title)
      await resolveFn() → "First Post" (同步返回)
      await applyFieldDirectivesAfter
      return CVCE(String!, "First Post") → "First Post"
      → .then: results.title = "First Post"

    executeField(author) [path=["post","author"]]:
      await applyFieldDirectives:
        → fieldDef.directives 包含 @auth AST
        → authHooks.before({ directiveArgs:{role:"admin"}, context:{user:null} })
        → !user → throw new Error("Unauthorized: Authentication required")
      → 路径 A: catch 捕获
        → new GraphQLError("Unauthorized...", ["post","author"], {code:INTERNAL_SERVER_ERROR})
        → exeContext.errors.push(...)
        → return null
      → resolver (loader.load) 从未执行！
      → .then: results.author = null

  Promise.all 完成
  return { title: "First Post", author: null }
```

**当前实际结果**（运行时验证）：

```json
{
  "data": {
    "post": {
      "title": "First Post",
      "author": null
    }
  },
  "errors": [
    {
      "message": "Unauthorized: Authentication required",
      "path": ["post", "author"],
      "extensions": { "code": "INTERNAL_SERVER_ERROR" }
    }
  ]
}
```

**DataLoader 批次边界**（运行时验证：`loaderCalls: 0`）：

- `authHooks.before` 在 resolver 之前执行（[directives.js L170](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/directives.js#L170)）
- before hook 抛错后，[executeField L154](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L154) 的 `await applyFieldDirectives(...)` reject
- 控制流直接跳到 catch（[L178](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178)），L164 的 `resolveFn` 永远不执行
- `context.loaders.user.load()` 从未被调用 → 0 个批次
- 这意味着 @auth 拒绝不会产生无效的 DataLoader 批次或缓存污染——这是正确的行为

**sibling 隔离**：title 正常返回 "First Post"，不受 author 的 @auth 拒绝影响。两个字段在同一个 `Promise.all` 中并发，但 executeField 各自独立的 try/catch 保证了隔离。

**path 形成**：
- `["post"]` 在根 executeSelectionSet 中创建（[L303](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L303)）
- `["post","author"]` 在 Post 的 executeSelectionSet 中创建
- GraphQLError.path 在 [executeField L181](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L181) 赋值为当前 fieldPath

**如果 author 是 NonNull（`author: User!`）**：
- 路径 A：catch 返回 null，CVCE 跳过，`User!` 未检查 → `data.post.author = null`（违规）
- 期望：author 的 NonNull 违规应冒泡，post 变 null（post 是 nullable），data.post = null
- 当前不冒泡——@auth 在 NonNull 字段上拒绝时会产生违规数据

**如果 admin 角色（@auth 允许）**：
- before hook 正常返回
- resolver 执行 `loader.load("1")` → 创建 batch，microtask 派发 → batchLoadFn 调用 `store.getUsersByIds(["1"])` → 返回 User
- 1 个批次，metrics.batched_calls = 1
- author 正常完成

### 9.4 风险矩阵

| 风险 | 影响层级 | 触发条件 | 当前行为 | 规范期望 | 根因 |
|---|---|---|---|---|---|
| errors 顺序不确定 | 结果 | 多个 sibling resolver 耗时不同 | errors 按完成顺序排列 | 建议按查询字段顺序 | executeField 内部 push 时机是 catch 时机 |
| 列表串行破坏 DataLoader 批次 | 性能 | 列表元素使用 loader | N 个元素 N 个批次 | 同 tick load 合并为 1 批次 | [completeValue L232](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L232) for+await |
| 列表元素失败不污染 sibling | 正确性 | 列表中某个元素 resolver 抛错 | 其他元素正常返回 | 同左 | 已正确（独立 CVCE） |
| NonNull 字段失败不冒泡（路径 A） | 正确性 | resolver/directive 在 NonNull 字段抛错 | NonNull 位置出现 null | null 冒泡到 nullable 父级 | [executeField L178-L186](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L178-L186) catch 跳过 CVCE |
| NonNull sibling 失败不影响兄弟 | 正确性 | 一个 NonNull sibling 抛错 | 另一个 sibling 仍返回结果，Promise.all 不 reject | NonNull 失败应使整个 selection set 冒泡 | executeField 永远 resolve，Promise.all 不 reject |
| DataLoader 局部失败隔离 | 正确性 | batchLoadFn 对某个 key 返回 Error | 只有该 key reject，其他正常 | 同左 | 已正确（[dataloader.js L107-L115](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/dataloader.js#L107-L115)） |
| DataLoader 缓存 rejection | 正确性 | 同一请求内重复 load 失败的 key | 第二次返回缓存的 rejection，不重试 | 合理，但 resolver 需知晓 | DataLoader 设计如此，可用 clear() 清除 |
| @auth 拒绝阻止 loader 调用 | 正确性/性能 | @auth before hook 抛错 | loader.load 不执行，0 批次 | 同左 | 已正确（before hook 在 resolver 前） |
| @auth 在 NonNull 字段上拒绝 | 正确性 | 字段类型为 NonNull 且 @auth 失败 | null 停在字段位置（违规） | null 冒泡到 nullable 父级 | 同"NonNull 字段失败不冒泡" |
| Mutation 字段并发 | 正确性 | mutation 包含多个字段 | 并发执行，顺序不确定 | 串行执行 | executeSelectionSet 不感知 operation 类型 |
| 请求间 DataLoader 隔离 | 安全 | 多个并发请求 | 每请求新 loader 实例，缓存不泄漏 | 同左 | 已正确（[index.js L206](file:///Users/huwenjie/项目/gsb/gsb-00380/src/index.js#L206)） |

### 9.5 修复优先级与并发相关测试建议

以下仅列出与并发/DataLoader 直接相关的修复，null 传播修复见第 8.8 节。

| 优先级 | 修复项 | 最小位置 | 应增加的测试 |
|---|---|---|---|
| P2 | Mutation 顶层字段串行 | [executeSelectionSet L302-L312](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L302-L312)：检测 operation.operation === 'mutation'，顶层用 for-await 替代 Promise.all | mutation 两个字段验证执行顺序为串行；query 仍并发；嵌套字段仍并发 |
| P3 | 列表元素并发 | [completeValue L232-L242](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L232-L242)：改用 Promise.all（须在 P0 null 传播修复后） | 列表 3 项验证并发启动；DataLoader 跨列表项批次合并为 1；NonNull 列表项失败时正确冒泡 |
| P7 | errors 顺序确定性 | [executeSelectionSet L305-L308](file:///Users/huwenjie/项目/gsb/gsb-00380/src/graphql/executor.js#L305-L308)：按字段顺序收集错误而非完成顺序 | 两个 sibling 以不同速度失败，验证 errors 顺序与查询字段顺序一致 |
| — | DataLoader 请求隔离 | 无需修改（已正确） | 两个并发请求验证 loader 缓存不共享（已有架构保证） |
| — | DataLoader 局部失败 | 无需修改（已正确） | batchLoadFn 返回含 Error 的数组，验证只有对应 key reject |

---

## 附录：运行时验证记录

以下结论均通过直接调用 `execute()` 并传入内联 schema 进行了运行时验证（二次验证后修正）：

1. **NonNull 子字段 resolver 抛错（路径 A）**: executeField catch 返回 null，CVCE 跳过，NonNull 未检查，无冒泡，1 条 error
2. **NonNull 子字段 resolver 返回 null（路径 B）**: 因 L177 缺 await，rejection 穿透 executeField 到父 CVCE，Object 层级意外冒泡成功，但每个 CVCE 重复 push 同一 error（2+ 条）
3. **NonNull 列表 `[Item!]!` 第二项返回 null（路径 B）**: null 冒泡到 Item 层但被 List catch 吞掉，列表不变成 null，data 不变成 null — 列表层级独立断裂
4. **NonNull 字段上 directive/resolver 抛错（路径 A）**: NonNull 位置出现 null，完全不冒泡 — 最严重的 spec 违规
5. **Mutation 字段并发执行**: `a-start, b-start, b-end, a-end` — 确认 P2
6. **@auth 未授权（nullable 字段）**: 返回 `INTERNAL_SERVER_ERROR`，path=["post","author"]，author=null — 路径 A，Nullable 字段结果碰巧正确
7. **@auth admin 角色**: 正常返回数据 — 行为正确
8. **列表项串行**: `1-start→1-end→2-start→2-end→3-start→3-end` — 确认 P3
9. **L177 加 await 后行为变化**: nullable Object 的 NonNull 子字段返回 null 时，data.field 从 null 变为 {name:null}，证明缺 await 是路径 B 冒泡的真正机制
10. **兄弟字段并发启动**: `a-start -> b-start -> b-end -> a-end`，a 先启动但 b 先完成，Promise.all 等待全部
11. **errors 顺序按完成时间**: 慢字段 a 先启动但后失败，errors 数组中 B 在 A 前，与查询顺序 `{ a b }` 相反
12. **列表元素串行且失败隔离**: `item1-start→item1-end→item2-start→item2-throw→item3-start→item3-end`，item2 失败不影响 item1/item3
13. **串行列表破坏 DataLoader 批次**: 3 个列表元素各调 loader.load，产生 3 个独立批次 `[["1"],["2"],["3"]]`，而非 1 个合并批次
14. **并发 sibling 的 loader 批次合并**: 同一 tick 内 3 次 load 合并为 1 个批次 `[["x","y","z"]]`
15. **DataLoader 局部失败隔离**: batchLoadFn 对 key="bad" 返回 Error，只有该 key reject，其他 key 正常 resolve
16. **DataLoader 缓存 rejected Promise**: 同一 loader 实例内 2 次 load("bad") 只触发 1 次 batchLoadFn，第二次返回缓存的 rejection
17. **DataLoader 请求级隔离**: 每请求 createLoaders() 创建新实例，_cache 和 _batch 不跨请求共享
18. **@auth 拒绝时 loader 不被调用**: before hook 抛错后 resolveFn 跳过，loaderCalls=0，无批次产生
19. **NonNull 字段 loader rejection 不冒泡（路径 A）**: `user: User!` 的 resolver 返回 rejected promise，executeField catch 返回 null，data.user=null（违规），data 不变成 null
