export const goalPlanHint =
  "Turn off Plan mode in the + menu before starting or resuming a goal."
export const maxGoalChars = 4000
export const maxImages = 4
export const maxImageBytes = 8 * 1024 * 1024
export const imageTypes = ["image/png", "image/jpeg", "image/webp"]

export function inheritedEffort(
  current: string | null,
  switching: boolean,
  supported?: string[],
) {
  if (switching && current && !supported?.includes(current)) return null
  return current
}

export type RemoteSkill = {
  id: string
  name: string
  description: string
}

export type MessageOptions = {
  skillId?: string
  images?: string[]
  plan?: boolean
  fast?: boolean
}

export type Question = {
  id: string
  question: string
  options: { label: string; description: string }[]
  isOther: boolean
}
