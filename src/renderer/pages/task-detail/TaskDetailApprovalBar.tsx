import { AlertCircle, Edit2, Play, Terminal, XCircle } from 'lucide-react'
import { Button, Input, Modal } from 'antd'
import { useTaskDetail } from './TaskDetailContext.js'
import { getPlanApprovalText } from './task-detail-utils.js'
import { renderMarkdown } from '../../utils/markdown.js'

/**
 * 任务审批与恢复控制栏/弹窗组件
 * 处理中断恢复 Alert 提示条、方案确认 Modal、编辑参数 Modal
 */
export default function TaskDetailApprovalBar() {
  const {
    pendingInterrupts,
    activePlanApproval,
    isPlanApprovalModalOpen,
    setClosedPlanApprovalId,
    handleApprovePlanWithFeedback,
    handleRejectPlanWithFeedback,
    editApprovalId,
    setEditApprovalId,
    editedArgsText,
    setEditedArgsText,
    handleResumeWithEditedArgs,
  } = useTaskDetail()

  return (
    <>
      {/* 顶部运行暂停 Alert 提示条 */}
      {pendingInterrupts.length > 0 && (
        <div
          style={{
            padding: '12px 24px',
            background: 'linear-gradient(90deg, #fffbeb 0%, #fef3c7 100%)',
            borderBottom: '1px solid #fde68a',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            boxShadow: 'inset 0 -2px 4px rgba(251, 191, 36, 0.03)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: '28px',
                height: '28px',
                borderRadius: '50%',
                background: '#fffdf5',
                border: '1px solid #fbbf24',
                color: '#d97706',
                boxShadow: '0 2px 4px rgba(217, 119, 6, 0.06)',
              }}
            >
              <AlertCircle size={15} />
            </span>
            <div>
              <div style={{ fontSize: '13px', fontWeight: 600, color: '#78350f' }}>运行已暂停</div>
              <div style={{ fontSize: '11px', color: '#92400e', marginTop: '1px' }}>
                Agent 触发了中断点，正在等待您确认或调整恢复参数。
              </div>
            </div>
          </div>
          <Button
            size="small"
            type="primary"
            onClick={() => {
              const element = document.getElementById('runtime-interrupts-panel')
              element?.scrollIntoView({ behavior: 'smooth', block: 'start' })
            }}
            style={{
              background: '#d97706',
              borderColor: '#d97706',
              borderRadius: '6px',
              fontSize: '12px',
              fontWeight: 600,
              boxShadow: '0 2px 6px rgba(217, 119, 6, 0.15)',
              display: 'flex',
              alignItems: 'center',
              height: '28px',
            }}
          >
            查看恢复点
          </Button>
        </div>
      )}

      {/* 方案待确认常驻 Alert 提示条（当弹窗被用户关闭/稍后确认时展示，方便随时重新唤起或直接执行） */}
      {activePlanApproval && !isPlanApprovalModalOpen && (
        <div
          style={{
            padding: '12px 24px',
            background: 'linear-gradient(90deg, #eff6ff 0%, #e0e7ff 100%)',
            borderBottom: '1px solid #c7d2fe',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            boxShadow: 'inset 0 -2px 4px rgba(86, 90, 253, 0.03)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <span
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                width: '28px',
                height: '28px',
                borderRadius: '50%',
                background: '#ffffff',
                border: '1px solid #818cf8',
                color: '#4f46e5',
                boxShadow: '0 2px 4px rgba(79, 70, 229, 0.08)',
              }}
            >
              <AlertCircle size={15} />
            </span>
            <div>
              <div style={{ fontSize: '13px', fontWeight: 600, color: '#1e1b4b' }}>执行方案待确认</div>
              <div style={{ fontSize: '11px', color: '#4338ca', marginTop: '1px' }}>
                Agent 已生成分步执行方案，请审阅方案后继续执行。
              </div>
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Button
              size="small"
              onClick={() => setClosedPlanApprovalId(null)}
              style={{
                borderRadius: '6px',
                fontSize: '12px',
                fontWeight: 500,
                height: '28px',
              }}
            >
              查看方案
            </Button>
            <Button
              size="small"
              type="primary"
              icon={<Play size={12} style={{ marginRight: '2px' }} />}
              onClick={() => void handleApprovePlanWithFeedback(activePlanApproval.id)}
              style={{
                background: '#565AFD',
                borderColor: '#565AFD',
                borderRadius: '6px',
                fontSize: '12px',
                fontWeight: 600,
                boxShadow: '0 2px 6px rgba(86, 90, 253, 0.2)',
                display: 'flex',
                alignItems: 'center',
                height: '28px',
              }}
            >
              确认并执行
            </Button>
          </div>
        </div>
      )}

      {/* Plan 方案确认浮层 Modal */}
      {activePlanApproval && (
        <Modal
          open={isPlanApprovalModalOpen}
          onCancel={() => setClosedPlanApprovalId(activePlanApproval.id)}
          footer={null}
          centered
          title={
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: '#0f172a' }}>
              <span style={{ color: '#565AFD', display: 'flex', alignItems: 'center' }}>
                <AlertCircle size={18} />
              </span>
              <span style={{ fontWeight: 700 }}>方案确认</span>
            </div>
          }
          width={640}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px', padding: '12px 0 4px 0' }}>
            <div style={{ fontSize: '13px', color: '#475569', lineHeight: 1.5 }}>
              Agent 已生成分步执行方案。同意后将自动切换到 Craft 模式开始执行；若需查看历史消息，可点击“稍后确认”，后续可在消息列表随时重新唤起。
            </div>
            <div
              style={{
                maxHeight: '360px',
                overflowY: 'auto',
                padding: '16px',
                borderRadius: '12px',
                border: '1px solid #dbeafe',
                background: '#f8fbff',
                color: '#334155',
                fontSize: '13px',
                lineHeight: 1.7,
              }}
            >
              {(() => {
                const planText = getPlanApprovalText(activePlanApproval)
                return planText ? renderMarkdown(planText) : activePlanApproval.reason
              })()}
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '6px' }}>
              {/* 放弃方案按钮：明确拒绝方案行为，防止手误直接取消任务 */}
              <Button
                danger
                type="text"
                size="middle"
                icon={<XCircle size={14} style={{ marginRight: '2px' }} />}
                onClick={() => {
                  Modal.confirm({
                    centered: true,
                    title: '确认放弃此方案？',
                    content: '放弃后该执行方案将被取消，任务将停止等待。',
                    okText: '确认放弃',
                    okType: 'danger',
                    cancelText: '再想想',
                    onOk: () => void handleRejectPlanWithFeedback(activePlanApproval.id),
                  })
                }}
                style={{ borderRadius: '8px', fontWeight: 500, height: '36px' }}
              >
                放弃方案
              </Button>
              <div style={{ display: 'flex', gap: '10px' }}>
                {/* 稍后确认按钮：仅关闭弹窗，不取消方案 */}
                <Button
                  size="middle"
                  onClick={() => setClosedPlanApprovalId(activePlanApproval.id)}
                  style={{ borderRadius: '8px', fontWeight: 500, height: '36px' }}
                >
                  稍后确认
                </Button>
                {/* 使用主题色按钮：同意方案并进入 Craft 模式执行 */}
                <Button
                  type="primary"
                  size="middle"
                  icon={<Play size={14} style={{ marginRight: '4px' }} />}
                  onClick={() => void handleApprovePlanWithFeedback(activePlanApproval.id)}
                  style={{
                    background: '#565AFD',
                    borderColor: '#565AFD',
                    borderRadius: '8px',
                    fontWeight: 600,
                    display: 'flex',
                    alignItems: 'center',
                    height: '36px',
                  }}
                >
                  同意方案并执行
                </Button>
              </div>
            </div>
          </div>
        </Modal>
      )}

      {/* 编辑恢复参数 Modal */}
      <Modal
        open={editApprovalId !== null}
        onCancel={() => setEditApprovalId(null)}
        onOk={() => void handleResumeWithEditedArgs()}
        centered
        title={
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: '#0f172a' }}>
            <span style={{ color: '#565AFD', display: 'flex', alignItems: 'center' }}>
              <Edit2 size={16} />
            </span>
            <span style={{ fontWeight: 700 }}>编辑参数并恢复执行</span>
          </div>
        }
        okText="按编辑参数恢复"
        cancelText="取消"
        /* 使用渐变主题色按钮 */
        okButtonProps={{
          style: {
            background: 'linear-gradient(135deg, #7B7EFE 0%, #565AFD 100%)',
            borderColor: '#565AFD',
            borderRadius: '6px',
            fontWeight: 600,
          },
        }}
        cancelButtonProps={{
          style: {
            borderRadius: '6px',
          },
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', padding: '12px 0 4px 0' }}>
          <div style={{ fontSize: '13px', color: '#475569', lineHeight: 1.5 }}>
            您可以修改以下 JSON 格式的参数，修改后的参数将在恢复执行时传递给 Agent 节点：
          </div>
          <div
            style={{
              position: 'relative',
              borderRadius: '8px',
              overflow: 'hidden',
              border: '1px solid #1e293b',
              boxShadow: '0 4px 12px rgba(0, 0, 0, 0.08)',
            }}
          >
            <div
              style={{
                background: '#1e293b',
                padding: '6px 12px',
                borderBottom: '1px solid #334155',
                fontSize: '11px',
                color: '#94a3b8',
                fontFamily: 'Consolas, Courier New, monospace',
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
              }}
            >
              <Terminal size={12} style={{ color: '#38bdf8' }} />
              arguments.json
            </div>
            <Input.TextArea
              rows={12}
              value={editedArgsText}
              onChange={(event) => setEditedArgsText(event.target.value)}
              style={{
                fontFamily: `'Fira Code', 'Consolas', 'Courier New', monospace`,
                fontSize: '12px',
                background: '#0f172a',
                color: '#38bdf8',
                border: 'none',
                padding: '12px',
                resize: 'none',
                overflowY: 'auto',
                outline: 'none',
                boxShadow: 'none',
              }}
            />
          </div>
        </div>
      </Modal>
    </>
  )
}
