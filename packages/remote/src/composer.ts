export const maxImages = 4
export const maxImageBytes = 8 * 1024 * 1024
export const imageTypes = ["image/png", "image/jpeg", "image/webp"]

export type MessageOptions = {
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
