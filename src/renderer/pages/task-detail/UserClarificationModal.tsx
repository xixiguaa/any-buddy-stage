import { useEffect, useMemo, useState } from 'react'
import { Button, Input, Modal, Tag } from 'antd'
import { Check, HelpCircle, Play, SkipForward } from 'lucide-react'
import type { ClarificationAnswer, ClarificationQuestion } from '../../../shared/types.js'
import { useTaskDetail } from './TaskDetailContext.js'
import { getUserClarificationPayload } from './task-detail-utils.js'

/** 预设选项与自定义选项对应的字母序号 */
const OPTION_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'
/** 自定义填写选项的内部键名 */
const CUSTOM_OPTION_KEY = '__custom__'

/**
 * 校验单道题目是否已完成有效作答
 */
function isQuestionAnswered(
  question: ClarificationQuestion,
  selectedKeys: string[],
  customText: string,
): boolean {
  if (selectedKeys.length === 0) {
    return false
  }
  if (selectedKeys.includes(CUSTOM_OPTION_KEY) && customText.trim().length === 0) {
    return false
  }
  // 至少选中了一个有效预设选项，或选中了自定义且内容非空
  const hasPreset = selectedKeys.some((key) => key !== CUSTOM_OPTION_KEY && Boolean(question.options[Number(key)]))
  const hasValidCustom = selectedKeys.includes(CUSTOM_OPTION_KEY) && customText.trim().length > 0
  return hasPreset || hasValidCustom
}

/**
 * 模糊问题反问补充弹窗组件
 * 支持单题与多题同时选择，每题按 A/B/C 展示预设选项并默认附加 D（其他/自定义填写）输入框
 */
export default function UserClarificationModal() {
  const {
    activeClarification,
    isClarificationModalOpen,
    setClosedClarificationId,
    handleSubmitClarification,
    handleSkipClarification,
  } = useTaskDetail()

  const payload = useMemo(
    () => getUserClarificationPayload(activeClarification),
    [activeClarification],
  )

  const [selectedKeysByQuestion, setSelectedKeysByQuestion] = useState<Record<string, string[]>>({})
  const [customTextByQuestion, setCustomTextByQuestion] = useState<Record<string, string>>({})
  const [submitting, setSubmitting] = useState(false)

  // 当出现新的反问请求时，重置上一次的临时填写状态
  useEffect(() => {
    setSelectedKeysByQuestion({})
    setCustomTextByQuestion({})
    setSubmitting(false)
  }, [activeClarification?.id])

  if (!activeClarification || !payload) {
    return null
  }

  const questions = payload.questions
  const answeredCount = questions.filter((question) =>
    isQuestionAnswered(
      question,
      selectedKeysByQuestion[question.id] ?? [],
      customTextByQuestion[question.id] ?? '',
    ),
  ).length
  const canSubmit = questions.length > 0 && answeredCount === questions.length

  /** 切换某道题下的选项选中态（支持单选与多选） */
  const handleToggleOption = (question: ClarificationQuestion, optionKey: string) => {
    if (submitting) return
    setSelectedKeysByQuestion((prev) => {
      const current = prev[question.id] ?? []
      if (!question.multiSelect) {
        return {
          ...prev,
          [question.id]: [optionKey],
        }
      }
      const exists = current.includes(optionKey)
      return {
        ...prev,
        [question.id]: exists
          ? current.filter((item) => item !== optionKey)
          : [...current, optionKey],
      }
    })
  }

  /** 提交全部题目的选择与自填内容，驱动 LLM 继续回答 */
  const handleConfirm = async () => {
    if (!canSubmit || submitting) return
    setSubmitting(true)
    try {
      const answers: ClarificationAnswer[] = questions.map((question) => {
        const keys = selectedKeysByQuestion[question.id] ?? []
        const selectedOptions = keys
          .filter((key) => key !== CUSTOM_OPTION_KEY)
          .map((key) => question.options[Number(key)]?.label)
          .filter((label): label is string => Boolean(label))
        const customText = keys.includes(CUSTOM_OPTION_KEY)
          ? (customTextByQuestion[question.id] ?? '').trim()
          : undefined

        return {
          questionId: question.id,
          question: question.question,
          selectedOptions,
          ...(customText ? { customText } : {}),
        }
      })

      await handleSubmitClarification(activeClarification.id, answers)
    } catch {
      // 错误提示已在 handleSubmitClarification 中弹出，这里保留现场方便用户修改重试
    } finally {
      setSubmitting(false)
    }
  }

  /** 跳过反问，交由 LLM 基于合理假设直接回答 */
  const handleSkip = async () => {
    if (submitting) return
    setSubmitting(true)
    try {
      await handleSkipClarification(activeClarification.id)
    } catch {
      // 错误提示已在 handleSkipClarification 中弹出
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Modal
      open={isClarificationModalOpen}
      onCancel={() => {
        if (!submitting) {
          setClosedClarificationId(activeClarification.id)
        }
      }}
      maskClosable={false}
      footer={null}
      centered
      width={680}
      title={
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingRight: '28px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: '#0f172a' }}>
            <span style={{ color: '#565AFD', display: 'inline-flex', alignItems: 'center' }}>
              <HelpCircle size={18} />
            </span>
            <span style={{ fontWeight: 700 }}>{payload.title || '需要补充一些信息'}</span>
          </div>
          <Tag
            style={{
              margin: 0,
              borderRadius: '999px',
              background: canSubmit ? '#ecfdf5' : '#eef2ff',
              borderColor: canSubmit ? '#a7f3d0' : '#c7d2fe',
              color: canSubmit ? '#047857' : '#4338ca',
              fontWeight: 600,
              fontSize: '12px',
            }}
          >
            已完成 {answeredCount} / {questions.length} 题
          </Tag>
        </div>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', paddingTop: '8px' }}>
        <div style={{ fontSize: '13px', color: '#475569', lineHeight: 1.55 }}>
          {payload.description || '为了给您更贴合场景的回答，请先确认以下问题；确认后 Agent 将结合您的选择继续作答。'}
        </div>

        {/* 题目列表滚动区域 */}
        <div
          style={{
            maxHeight: '420px',
            overflowY: 'auto',
            display: 'flex',
            flexDirection: 'column',
            gap: '14px',
            paddingRight: '4px',
          }}
        >
          {questions.map((question, qIndex) => {
            const selectedKeys = selectedKeysByQuestion[question.id] ?? []
            const customText = customTextByQuestion[question.id] ?? ''
            const allowCustom = question.allowCustom !== false
            const isCustomSelected = selectedKeys.includes(CUSTOM_OPTION_KEY)
            const customLetter = OPTION_LETTERS[question.options.length] ?? String(question.options.length + 1)
            const answered = isQuestionAnswered(question, selectedKeys, customText)

            return (
              <div
                key={question.id}
                style={{
                  padding: '14px 16px',
                  borderRadius: '12px',
                  border: answered ? '1px solid #c7d2fe' : '1px solid #e2e8f0',
                  background: answered ? '#fafbff' : '#f8fafc',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '10px',
                  transition: 'all 0.15s ease',
                }}
              >
                {/* 题干行：题号、问题文本、单/多选标识 */}
                <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '10px' }}>
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', flex: 1 }}>
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        width: '20px',
                        height: '20px',
                        borderRadius: '6px',
                        background: answered ? '#565AFD' : '#e2e8f0',
                        color: answered ? '#ffffff' : '#475569',
                        fontSize: '12px',
                        fontWeight: 700,
                        flexShrink: 0,
                        marginTop: '1px',
                      }}
                    >
                      {qIndex + 1}
                    </span>
                    <div style={{ fontSize: '13.5px', fontWeight: 600, color: '#0f172a', lineHeight: 1.5 }}>
                      {question.question}
                    </div>
                  </div>
                  <Tag
                    style={{
                      margin: 0,
                      flexShrink: 0,
                      fontSize: '11px',
                      borderRadius: '6px',
                      color: '#64748b',
                      background: '#ffffff',
                      borderColor: '#e2e8f0',
                    }}
                  >
                    {question.multiSelect ? '可多选' : '单选'}
                  </Tag>
                </div>

                {/* 预设选项（A / B / C ...） */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                  {question.options.map((option, optIndex) => {
                    const optionKey = String(optIndex)
                    const letter = OPTION_LETTERS[optIndex] ?? String(optIndex + 1)
                    const selected = selectedKeys.includes(optionKey)
                    return (
                      <button
                        key={`${question.id}-${optionKey}`}
                        type="button"
                        onClick={() => handleToggleOption(question, optionKey)}
                        style={{
                          display: 'flex',
                          alignItems: 'flex-start',
                          justifyContent: 'space-between',
                          gap: '10px',
                          width: '100%',
                          textAlign: 'left',
                          padding: '10px 12px',
                          borderRadius: '10px',
                          border: selected ? '1.5px solid #565AFD' : '1px solid #e2e8f0',
                          background: selected ? '#eef2ff' : '#ffffff',
                          cursor: submitting ? 'not-allowed' : 'pointer',
                          transition: 'all 0.15s ease',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'flex-start', gap: '10px', flex: 1 }}>
                          <span
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              width: '22px',
                              height: '22px',
                              borderRadius: question.multiSelect ? '6px' : '999px',
                              background: selected ? '#565AFD' : '#f1f5f9',
                              color: selected ? '#ffffff' : '#475569',
                              fontSize: '12px',
                              fontWeight: 700,
                              flexShrink: 0,
                            }}
                          >
                            {letter}
                          </span>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', flex: 1 }}>
                            <span style={{ fontSize: '13px', fontWeight: 500, color: '#1e293b', lineHeight: 1.45 }}>
                              {option.label}
                            </span>
                            {option.description && (
                              <span style={{ fontSize: '12px', color: '#64748b', lineHeight: 1.4 }}>
                                {option.description}
                              </span>
                            )}
                          </div>
                        </div>
                        {selected && (
                          <span style={{ color: '#565AFD', display: 'inline-flex', alignItems: 'center', marginTop: '2px', flexShrink: 0 }}>
                            <Check size={16} />
                          </span>
                        )}
                      </button>
                    )
                  })}

                  {/* 默认最后一个字母选项（通常为 D）：其他（自定义填写） */}
                  {allowCustom && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      <button
                        type="button"
                        onClick={() => handleToggleOption(question, CUSTOM_OPTION_KEY)}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: '10px',
                          width: '100%',
                          textAlign: 'left',
                          padding: '10px 12px',
                          borderRadius: '10px',
                          border: isCustomSelected ? '1.5px solid #565AFD' : '1px solid #e2e8f0',
                          background: isCustomSelected ? '#eef2ff' : '#ffffff',
                          cursor: submitting ? 'not-allowed' : 'pointer',
                          transition: 'all 0.15s ease',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                          <span
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              width: '22px',
                              height: '22px',
                              borderRadius: question.multiSelect ? '6px' : '999px',
                              background: isCustomSelected ? '#565AFD' : '#f1f5f9',
                              color: isCustomSelected ? '#ffffff' : '#475569',
                              fontSize: '12px',
                              fontWeight: 700,
                              flexShrink: 0,
                            }}
                          >
                            {customLetter}
                          </span>
                          <span style={{ fontSize: '13px', fontWeight: 500, color: '#1e293b' }}>
                            其他（自定义填写）
                          </span>
                        </div>
                        {isCustomSelected && (
                          <span style={{ color: '#565AFD', display: 'inline-flex', alignItems: 'center', flexShrink: 0 }}>
                            <Check size={16} />
                          </span>
                        )}
                      </button>

                      {isCustomSelected && (
                        <Input.TextArea
                          autoFocus
                          rows={2}
                          value={customText}
                          disabled={submitting}
                          maxLength={1000}
                          placeholder={question.customPlaceholder || '请填写您的具体需求或补充信息...'}
                          onChange={(event) => {
                            const nextValue = event.target.value
                            setCustomTextByQuestion((prev) => ({
                              ...prev,
                              [question.id]: nextValue,
                            }))
                          }}
                          style={{
                            borderRadius: '8px',
                            fontSize: '13px',
                            borderColor: customText.trim() ? '#818cf8' : '#cbd5e1',
                          }}
                        />
                      )}
                    </div>
                  )}
                </div>
              </div>
            )
          })}
        </div>

        {/* 底部操作按钮区 */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '4px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Button
              size="middle"
              disabled={submitting}
              icon={<SkipForward size={14} style={{ marginRight: '2px' }} />}
              onClick={() => void handleSkip()}
              style={{ borderRadius: '8px', height: '36px', color: '#475569' }}
            >
              跳过，直接回答
            </Button>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <Button
              size="middle"
              disabled={submitting}
              onClick={() => setClosedClarificationId(activeClarification.id)}
              style={{ borderRadius: '8px', fontWeight: 500, height: '36px' }}
            >
              稍后填写
            </Button>
            <Button
              type="primary"
              size="middle"
              loading={submitting}
              disabled={!canSubmit}
              icon={<Play size={14} style={{ marginRight: '4px' }} />}
              onClick={() => void handleConfirm()}
              style={{
                background: canSubmit ? '#565AFD' : undefined,
                borderColor: canSubmit ? '#565AFD' : undefined,
                borderRadius: '8px',
                fontWeight: 600,
                display: 'flex',
                alignItems: 'center',
                height: '36px',
              }}
            >
              确认并继续
            </Button>
          </div>
        </div>
      </div>
    </Modal>
  )
}
