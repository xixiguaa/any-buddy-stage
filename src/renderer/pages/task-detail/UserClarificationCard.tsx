import { useEffect, useMemo, useState } from 'react'
import { ChevronLeft, ChevronRight, Info, Pencil, X } from 'lucide-react'
import type { ClarificationAnswer, ClarificationQuestion } from '../../../shared/types.js'
import { useTaskDetail } from './TaskDetailContext.js'
import { getUserClarificationPayload } from './task-detail-utils.js'

/** 预设选项字母编号（A、B、C...） */
const OPTION_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'

/**
 * 判断单道题目是否已完成有效作答（已选至少一个选项，或填写了自定义内容）
 */
function isQuestionAnswered(selectedIndices: number[], customText: string): boolean {
  return selectedIndices.length > 0 || customText.trim().length > 0
}

/**
 * 判断所有反问题目是否均已完成有效作答
 */
function canSubmitCheck(
  questions: ClarificationQuestion[],
  selectedByQuestion: Record<string, number[]>,
  customTextByQuestion: Record<string, string>,
): boolean {
  return questions.every((question) =>
    isQuestionAnswered(
      selectedByQuestion[question.id] ?? [],
      customTextByQuestion[question.id] ?? '',
    ),
  )
}

/**
 * 消息流底部内联反问澄清卡片（参照 ReplyInterruptedCard 极简交互风格）
 * 仅在存在待补充信息的反问请求时渲染于最新一条消息块下方
 */
export default function UserClarificationCard() {
  const {
    activeClarification,
    handleSubmitClarification,
    handleSkipClarification,
  } = useTaskDetail()

  const payload = useMemo(
    () => getUserClarificationPayload(activeClarification),
    [activeClarification],
  )

  const [selectedByQuestion, setSelectedByQuestion] = useState<Record<string, number[]>>({})
  const [customTextByQuestion, setCustomTextByQuestion] = useState<Record<string, string>>({})
  const [currentIndex, setCurrentIndex] = useState(0)
  const [submitting, setSubmitting] = useState(false)

  // 切换到新的反问请求时重置局部勾选、翻页和输入状态
  useEffect(() => {
    setSelectedByQuestion({})
    setCustomTextByQuestion({})
    setCurrentIndex(0)
    setSubmitting(false)
  }, [activeClarification?.id])

  if (!activeClarification || !payload) {
    return null
  }

  const questions = payload.questions
  const totalQuestions = questions.length
  const safeIndex = Math.min(currentIndex, Math.max(totalQuestions - 1, 0))
  const currentQuestion = questions[safeIndex]
  if (!currentQuestion) {
    return null
  }

  const isLastQuestion = safeIndex >= totalQuestions - 1
  const currentSelectedIndices = selectedByQuestion[currentQuestion.id] ?? []
  const currentCustomText = customTextByQuestion[currentQuestion.id] ?? ''
  const isCurrentAnswered = isQuestionAnswered(currentSelectedIndices, currentCustomText)
  const showNextStep = !isLastQuestion && !canSubmitCheck(questions, selectedByQuestion, customTextByQuestion)
  const canSubmit = !submitting
    && totalQuestions > 0
    && canSubmitCheck(questions, selectedByQuestion, customTextByQuestion)

  /** 切换预设选项选中状态（单选再次点击可取消，多选支持自由增删） */
  const handleToggleOption = (question: ClarificationQuestion, optionIndex: number) => {
    if (submitting) return
    setSelectedByQuestion((prev) => {
      const current = prev[question.id] ?? []
      if (question.multiSelect) {
        const exists = current.includes(optionIndex)
        return {
          ...prev,
          [question.id]: exists
            ? current.filter((idx) => idx !== optionIndex)
            : [...current, optionIndex],
        }
      }
      return {
        ...prev,
        [question.id]: current.includes(optionIndex) ? [] : [optionIndex],
      }
    })
  }

  /** 提交全部题目的选择或补充文本 */
  const handleSubmit = async () => {
    if (!canSubmit) return
    setSubmitting(true)
    try {
      const answers: ClarificationAnswer[] = questions.map((question) => {
        const indices = selectedByQuestion[question.id] ?? []
        const selectedOptions = indices
          .map((idx) => question.options[idx]?.label)
          .filter((label): label is string => Boolean(label))
        const customText = (customTextByQuestion[question.id] ?? '').trim()

        return {
          questionId: question.id,
          question: question.question,
          selectedOptions,
          ...(customText ? { customText } : {}),
        }
      })

      await handleSubmitClarification(activeClarification.id, answers)
    } catch {
      // 提交失败已在 handleSubmitClarification 中提示，保留现场便于用户重试
    } finally {
      setSubmitting(false)
    }
  }

  /** 跳过当前反问，让模型按常规假设继续作答 */
  const handleSkip = async () => {
    if (submitting) return
    setSubmitting(true)
    try {
      await handleSkipClarification(activeClarification.id)
    } catch {
      // 跳过失败已在 handleSkipClarification 中提示
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div
      style={{
        width: '100%',
        maxWidth: '760px',
        background: '#f8faff',
        border: '1px solid #dbe4ff',
        borderRadius: '12px',
        padding: '16px 20px',
        boxSizing: 'border-box',
        boxShadow: '0 4px 18px rgba(86, 90, 253, 0.06)',
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
        alignSelf: 'flex-start',
      }}
    >
      {/* 顶部栏：轻量分类标题 + 右上角翻页（多题时）与跳过按钮 */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px' }}>
        <span style={{ fontSize: '12.5px', fontWeight: 500, color: '#64748b', lineHeight: 1.4 }}>
          {payload.title || '任务确认'}
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
          {totalQuestions > 1 && (
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '2px',
                padding: '2px 4px',
                borderRadius: '8px',
                background: '#eef2ff',
                border: '1px solid #dbe4ff',
              }}
            >
              <button
                type="button"
                title="上一题"
                disabled={submitting || safeIndex <= 0}
                onClick={() => setCurrentIndex((prev) => Math.max(0, prev - 1))}
                style={{
                  width: '20px',
                  height: '20px',
                  padding: 0,
                  border: 'none',
                  background: 'transparent',
                  color: safeIndex <= 0 ? '#cbd5e1' : '#475569',
                  borderRadius: '5px',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: submitting || safeIndex <= 0 ? 'not-allowed' : 'pointer',
                }}
              >
                <ChevronLeft size={14} />
              </button>
              <span style={{ fontSize: '11.5px', fontWeight: 600, color: '#475569', padding: '0 4px', userSelect: 'none' }}>
                {safeIndex + 1} / {totalQuestions}
              </span>
              <button
                type="button"
                title="下一题"
                disabled={submitting || isLastQuestion}
                onClick={() => setCurrentIndex((prev) => Math.min(totalQuestions - 1, prev + 1))}
                style={{
                  width: '20px',
                  height: '20px',
                  padding: 0,
                  border: 'none',
                  background: 'transparent',
                  color: isLastQuestion ? '#cbd5e1' : '#475569',
                  borderRadius: '5px',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  cursor: submitting || isLastQuestion ? 'not-allowed' : 'pointer',
                }}
              >
                <ChevronRight size={14} />
              </button>
            </div>
          )}
          <button
            type="button"
            title="跳过"
            disabled={submitting}
            onClick={() => void handleSkip()}
            style={{
              width: '24px',
              height: '24px',
              padding: 0,
              border: 'none',
              background: 'transparent',
              color: '#94a3b8',
              borderRadius: '6px',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: submitting ? 'not-allowed' : 'pointer',
              opacity: submitting ? 0.45 : 1,
            }}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* 可选上下文背景说明 */}
      {payload.description && (
        <div
          style={{
            fontSize: '12px',
            lineHeight: 1.55,
            color: '#475569',
            background: '#eef2ff',
            borderRadius: '6px',
            padding: '6px 10px',
            borderLeft: '2px solid #818cf8',
            display: 'flex',
            alignItems: 'flex-start',
            gap: '6px',
          }}
        >
          <Info size={14} style={{ color: '#565AFD', marginTop: '2px', flexShrink: 0 }} />
          <span style={{ flex: 1, wordBreak: 'break-word' }}>{payload.description}</span>
        </div>
      )}

      {/* 当前页问题渲染区（多题时通过右上角左右箭头切换） */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
        {/* 题干 */}
        <div style={{ fontSize: '14px', fontWeight: 600, color: '#0f172a', lineHeight: 1.5 }}>
          {totalQuestions > 1 ? `${safeIndex + 1}. ` : ''}
          {currentQuestion.question}
          {currentQuestion.multiSelect && (
            <span style={{ marginLeft: '6px', fontSize: '12px', fontWeight: 400, color: '#64748b' }}>
              (可多选)
            </span>
          )}
        </div>

        {/* 选项列表 */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
          {currentQuestion.options.map((option, optIndex) => {
            const selected = currentSelectedIndices.includes(optIndex)
            const letter = OPTION_LETTERS[optIndex] ?? String(optIndex + 1)

            return (
              <div
                key={`${currentQuestion.id}-${optIndex}`}
                role="button"
                tabIndex={submitting ? -1 : 0}
                onClick={() => handleToggleOption(currentQuestion, optIndex)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    handleToggleOption(currentQuestion, optIndex)
                  }
                }}
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: '10px',
                  padding: '7px 10px',
                  margin: '0 -4px',
                  borderRadius: '8px',
                  background: selected ? '#eef2ff' : 'transparent',
                  border: selected ? '1px solid #a5b4fc' : '1px solid transparent',
                  cursor: submitting ? 'not-allowed' : 'pointer',
                  opacity: submitting ? 0.6 : 1,
                  transition: 'all 0.15s ease',
                }}
              >
                <span
                  style={{
                    width: '20px',
                    height: '20px',
                    flexShrink: 0,
                    borderRadius: '50%',
                    background: selected ? '#565AFD' : '#e2e8f0',
                    color: selected ? '#ffffff' : '#475569',
                    fontSize: '12px',
                    fontWeight: selected ? 600 : 500,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    marginTop: '1px',
                    transition: 'all 0.15s ease',
                  }}
                >
                  {letter}
                </span>
                <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '2px', lineHeight: 1.45 }}>
                  <span style={{ fontSize: '13.5px', fontWeight: 500, color: '#1e293b' }}>
                    {option.label}
                  </span>
                  {option.description && (
                    <span style={{ fontSize: '12px', color: '#64748b' }}>
                      {option.description}
                    </span>
                  )}
                </div>
              </div>
            )
          })}

          {/* 内联自定义填写行（参照 ReplyInterruptedCard.vue 的 .ask-custom-row） */}
          {currentQuestion.allowCustom !== false && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '10px',
                padding: '6px 10px',
                margin: '0 -4px',
                borderRadius: '8px',
                background: currentCustomText.trim() ? '#ffffff' : 'transparent',
                border: currentCustomText.trim() ? '1px solid #c7d2fe' : '1px solid transparent',
                opacity: submitting ? 0.55 : 1,
              }}
            >
              <span
                style={{
                  width: '20px',
                  height: '20px',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: '#94a3b8',
                  flexShrink: 0,
                }}
              >
                <Pencil size={13} />
              </span>
              <input
                type="text"
                value={currentCustomText}
                disabled={submitting}
                maxLength={1000}
                placeholder={currentQuestion.customPlaceholder || '其他（请填写）'}
                onChange={(event) => {
                  const value = event.target.value
                  setCustomTextByQuestion((prev) => ({
                    ...prev,
                    [currentQuestion.id]: value,
                  }))
                }}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' || event.shiftKey) return
                  if (canSubmit) {
                    event.preventDefault()
                    void handleSubmit()
                  } else if (showNextStep && isCurrentAnswered) {
                    event.preventDefault()
                    setCurrentIndex((prev) => Math.min(totalQuestions - 1, prev + 1))
                  }
                }}
                style={{
                  flex: 1,
                  minWidth: 0,
                  background: 'transparent',
                  border: 'none',
                  outline: 'none',
                  color: '#1e293b',
                  fontSize: '13px',
                  fontFamily: 'inherit',
                }}
              />
            </div>
          )}
        </div>
      </div>

      {/* 底部右对齐胶囊按钮：跳过 + 下一题/提交 */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '10px', marginTop: '2px' }}>
        <button
          type="button"
          disabled={submitting}
          onClick={() => void handleSkip()}
          style={{
            minWidth: '68px',
            height: '30px',
            padding: '0 16px',
            borderRadius: '15px',
            border: '1px solid #e2e8f0',
            background: '#ffffff',
            color: '#475569',
            fontSize: '12.5px',
            fontWeight: 500,
            cursor: submitting ? 'not-allowed' : 'pointer',
            opacity: submitting ? 0.55 : 1,
          }}
        >
          跳过
        </button>
        {showNextStep ? (
          <button
            type="button"
            disabled={submitting || !isCurrentAnswered}
            onClick={() => setCurrentIndex((prev) => Math.min(totalQuestions - 1, prev + 1))}
            style={{
              minWidth: '68px',
              height: '30px',
              padding: '0 18px',
              borderRadius: '15px',
              border: 'none',
              background: !submitting && isCurrentAnswered ? '#565AFD' : '#cbd5e1',
              color: '#ffffff',
              fontSize: '12.5px',
              fontWeight: 500,
              cursor: !submitting && isCurrentAnswered ? 'pointer' : 'not-allowed',
              transition: 'background 0.15s ease',
            }}
          >
            下一题
          </button>
        ) : (
          <button
            type="button"
            disabled={!canSubmit}
            onClick={() => void handleSubmit()}
            style={{
              minWidth: '68px',
              height: '30px',
              padding: '0 18px',
              borderRadius: '15px',
              border: 'none',
              background: canSubmit ? '#565AFD' : '#cbd5e1',
              color: '#ffffff',
              fontSize: '12.5px',
              fontWeight: 500,
              cursor: canSubmit ? 'pointer' : 'not-allowed',
              transition: 'background 0.15s ease',
            }}
          >
            {submitting ? '提交中...' : '提交'}
          </button>
        )}
      </div>
    </div>
  )
}
