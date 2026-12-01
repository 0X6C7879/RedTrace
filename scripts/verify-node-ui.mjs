import { chromium } from 'playwright'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'

const base = process.argv[2] ?? 'http://127.0.0.1:18081'
const output = path.resolve(process.argv[3] ?? '.redtrace/tmp/node-ui.png')
const title = `Browser FGS acceptance ${Date.now()}`
await mkdir(path.dirname(output), { recursive: true })
const executablePath = process.env.REDTRACE_BROWSER_PATH
const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
const page = await browser.newPage({ viewport: { width: 1440, height: 960 } }), errors = [], answers = []
page.on('pageerror', error => errors.push(error.message))
page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
page.on('dialog', dialog => dialog.accept(answers.shift()))
try {
  await page.goto(base, { waitUntil: 'load' })
  await page.getByRole('button', { name: '新建', exact: true }).click()
  const modal = page.locator('[x-show="showNewProject"]')
  await modal.locator('select').selectOption('general')
  await modal.locator('input[x-model="newProject.title"]').fill(title)
  await modal.locator('textarea').nth(0).fill('Local browser fixture')
  await modal.locator('textarea').nth(1).fill('Operate Goal, Step and Finding')
  await modal.locator('input[type="checkbox"]').uncheck()
  await modal.locator('button').last().click()
  await page.getByRole('button', { name: 'FGS 图', exact: true }).click()
  await page.locator('#cy').waitFor()
  const projects = await (await fetch(`${base}/projects`)).json(), projectId = projects.find(project => project.title === title).id

  answers.push('Browser sub goal', 'goal')
  await page.evaluate(() => Alpine.$data(document.body).createFgs('goal'))
  await page.getByText('Browser sub goal', { exact: true }).waitFor()
  answers.push('Browser manual step', 'origin', 'goal')
  await page.getByRole('button', { name: '执行动态', exact: true }).click()
  await page.getByRole('button', { name: '新增 Soldier Mission', exact: true }).click()
  await page.getByTestId('fgs-node-detail').getByText('Browser manual step', { exact: true }).waitFor()
  const factResponse = await fetch(`${base}/v2/projects/${projectId}/facts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ description: 'Verified browser evidence', evidence: [{ description: 'Local fixture observation' }] }) })
  if (!factResponse.ok) throw new Error(`Fact creation failed: ${factResponse.status}`)
  const fact = await factResponse.json()
  answers.push('Browser finding', 'Visible evidence finding', fact.id, 'fixture', 'low', '')
  await page.evaluate(() => Alpine.$data(document.body).createFgs('finding'))
  await page.getByText('Browser finding', { exact: true }).waitFor()
  const goal = (await (await fetch(`${base}/v2/projects/${projectId}/graph`)).json()).goals.find(goal => goal.description === 'Browser sub goal')
  await page.evaluate(id => Alpine.$data(document.body).selectFgsNode('goal', id), goal.id)
  await page.getByRole('button', { name: '验收目标', exact: true }).click()
  const acceptance = page.getByRole('dialog', { name: '验收目标', exact: true })
  await acceptance.locator(`input[value="${fact.id}"]`).check()
  await acceptance.getByRole('button', { name: '以所选成果验收', exact: true }).click()
  await acceptance.waitFor({ state: 'hidden' })
  const box = await page.getByTestId('fgs-node-detail').boundingBox()
  if (!box || box.width < 100 || box.height < 40) throw new Error(`FGS selection has invalid geometry: ${JSON.stringify(box)}`)
  await page.screenshot({ path: output, fullPage: true })

  for (const name of ['Skills', 'MCP', 'WebShell', '打开 C2', '插件', '日志', '设置', '任务']) {
    await page.getByRole('button', { name, exact: true }).click()
    if (!(await page.locator('main:visible, [x-show]:visible').count())) throw new Error(`${name} page did not render`)
  }
  const graph = await (await fetch(`${base}/v2/projects/${projectId}/graph`)).json()
  if (!graph.goals.some(goal => goal.description === 'Browser sub goal' && goal.status === 'achieved')) throw new Error('Sub Goal update was not persisted')
  if (!graph.steps.some(step => step.description === 'Browser manual step')) throw new Error('Step create was not persisted')
  if (!graph.findings.some(finding => finding.title === 'Browser finding')) throw new Error('Finding create was not persisted')
  if (graph.nodes.some(node => !['scope', 'fact', 'finding', 'subgoal', 'goal', 'step'].includes(node.nodeType))) throw new Error('Unexpected FGS node type')
  if (graph.steps.some(step => step.description === 'Browser manual step' && step.status === 'pending' && !graph.nodes.some(node => node.nodeType === 'step' && node.id === step.id))) throw new Error('Pending Step missing from FGS canvas')
  if (errors.length) throw new Error(`Browser errors: ${errors.join(' | ')}`)
  console.log(JSON.stringify({ ok: true, screenshot: output, geometry: box, goals: graph.goals.length, steps: graph.steps.length, findings: graph.findings.length }))
} finally { await browser.close() }
