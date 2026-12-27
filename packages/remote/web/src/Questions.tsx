import { useState } from "react"
import type { Question } from "../../src/composer"

export function Questions({
  questions,
  disabled,
  onAnswer,
}: {
  questions: Question[]
  disabled: boolean
  onAnswer: (answers: string[]) => void
}) {
  const [answers, setAnswers] = useState<string[]>(() =>
    questions.map(() => ""),
  )
  function update(index: number, value: string) {
    setAnswers((list) => list.map((old, i) => (i === index ? value : old)))
  }
  return (
    <form
      className="approval questions"
      onSubmit={(event) => {
        event.preventDefault()
        if (!disabled) onAnswer(answers)
      }}
    >
      {questions.map((q, index) => (
        <fieldset key={q.id} disabled={disabled}>
          <legend>{q.question}</legend>
          {q.options.map((option, i) => (
            <label key={i}>
              <input
                type="radio"
                name={String(index)}
                checked={answers[index] === option.label}
                onChange={() => update(index, option.label)}
              />
              <span>
                {option.label}
                <small>{option.description}</small>
              </span>
            </label>
          ))}
          {(q.isOther || !q.options.length) && (
            <input
              aria-label={q.question}
              placeholder="Your answer"
              maxLength={4096}
              value={
                q.options.some((o) => o.label === answers[index]) ?
                  ""
                : answers[index]
              }
              onChange={(event) => update(index, event.target.value)}
            />
          )}
        </fieldset>
      ))}
      <button
        className="primary"
        disabled={disabled || answers.some((a) => !a.trim())}
      >
        Submit answers
      </button>
    </form>
  )
}
