/**
 * 「说话人 → 角色音色」的建议层。
 *
 * 角色卡（R19）上存了音色，但配音是另一条链路（分镜表的「添加配音」），两者此前
 * 完全没有关系：用户给角色挑了音色，配音时还得自己在下拉里再找一遍同一个音色。
 *
 * 这里只做"建议"，不自动改用户的选择：配音草稿里的音色是用户显式选的，
 * 悄悄覆盖会让人以为自己选错了。
 */

/** 画布上一张角色卡里跟配音有关的两个字段 */
export interface SpeakerCharacter {
  id: string
  /** 角色名 = 角色卡节点标题 */
  name: string
  /** 角色音色 id；没选就是空 */
  voice?: string
}

export interface VoiceSuggestion {
  characterId: string
  characterName: string
  voice: string
  /** 中文说明，直接显示给用户 */
  reason: string
}

/** 说话人比对用的归一：去首尾空白。中文不做大小写折叠，但英文名顺手折一下 */
function normalize(name: string): string {
  return name.trim().toLocaleLowerCase()
}

/**
 * 按说话人找角色音色。
 *
 * 三种情况返回 null（**都不算错**，界面只是不显示建议）：
 * 1. 说话人为空（用户还没写"角色：台词"）；
 * 2. 画布上没有同名角色卡；
 * 3. 有同名角色卡，但它还没选音色 —— 这恰恰是用户该去补的地方，
 *    所以这里额外给一句提示，见 `speakerHint`。
 */
export function suggestVoiceForSpeaker(
  speaker: string,
  characters: readonly SpeakerCharacter[],
): VoiceSuggestion | null {
  const key = normalize(speaker)
  if (!key) return null
  const hit = characters.find((item) => normalize(item.name) === key)
  if (!hit) return null
  const voice = (hit.voice ?? '').trim()
  if (!voice) return null
  return {
    characterId: hit.id,
    characterName: hit.name.trim(),
    voice,
    reason: `画布上的角色卡「${hit.name.trim()}」存了这个音色`,
  }
}

/**
 * 同名角色卡存在但没选音色时的提示。
 *
 * 单独给一条，是因为"没有建议"和"有角色但没配"对用户是两件事：
 * 前者什么都不用做，后者值得回角色卡补一下。
 */
export function speakerHint(
  speaker: string,
  characters: readonly SpeakerCharacter[],
): string {
  const key = normalize(speaker)
  if (!key) return ''
  const hit = characters.find((item) => normalize(item.name) === key)
  if (!hit) return ''
  if ((hit.voice ?? '').trim()) return ''
  return `画布上的角色卡「${hit.name.trim()}」还没选音色，配音音色需要在这里手动选`
}

/** 画布节点 → 建议层输入（只挑 character 节点，顺序跟随画布） */
export function speakerCharacters(
  nodes: readonly { id: string; data: { kind: string; title?: string; voice?: string } }[],
): SpeakerCharacter[] {
  return nodes
    .filter((node) => node.data.kind === 'character')
    .map((node) => ({
      id: node.id,
      name: (node.data.title ?? '').trim(),
      voice: node.data.voice,
    }))
}
