// Toy trial metric: posts 10 items to /toy/add and checks each appears exactly once in /toy/items.
const N = 10

interface Item { id: number, from: string, text: string }

export async function score(trial: { request(method: 'GET' | 'POST', path: string, body?: unknown): Promise<any> }) {
  const tag = `run-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  for (let i = 0; i < N; i++) {
    await trial.request('POST', '/toy/add', { as: 'metric', text: `${tag}-${i}` })
  }
  const items = (await trial.request('GET', '/toy/items')) as Item[]
  const counts = Array.from({ length: N }, (_, i) => {
    const marker = `${tag}-${i}`
    return items.filter((it) => it.text.endsWith(marker)).length
  })
  const exact = counts.filter((c) => c === 1).length
  const value = exact / N
  return { score: value, pass: value === 1, details: { items: N, exactlyOnce: exact, counts } }
}
