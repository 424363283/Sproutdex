import { useState } from 'react';
import { Alert, Form, InputNumber, Modal, Segmented, Slider } from 'antd';
import { SlidersHorizontal } from 'lucide-react';

type Props = {
  open: boolean;
  marketLabel: string;
  max: number;
  leverage: number;
  cross: boolean;
  onlyIsolated?: boolean;
  needsWallet: boolean;
  needsAuthorization: boolean;
  busy: boolean;
  error?: string;
  onClose: () => void;
  afterClose: () => void;
  onSave: (value: number, cross: boolean) => Promise<void>;
};

export default function LeverageDialog({ open, marketLabel, max, leverage, cross, onlyIsolated, needsWallet, needsAuthorization, busy, error, onClose, afterClose, onSave }: Props) {
  const [value, setValue] = useState(Math.max(1, Math.min(leverage, max)));
  const [isCross, setCross] = useState(cross && !onlyIsolated);
  const [attempted, setAttempted] = useState(false);
  const modeHint = onlyIsolated ? '该市场仅支持逐仓。'
    : isCross ? '全仓仓位共享可用保证金。' : '分配的保证金仅用于该仓位。';

  return <Modal open={open} centered width={420} className="leverage-modal"
    title={<div className="leverage-title">
      <span className="leverage-title-icon"><SlidersHorizontal size={18} aria-hidden="true" /></span>
      <span><strong>调整杠杆</strong><small>{marketLabel} 永续</small></span>
    </div>}
    onCancel={() => { if (!busy) onClose(); }} afterClose={afterClose}
    okText={needsWallet ? '连接钱包' : needsAuthorization ? '授权交易并调整' : '确认杠杆'} cancelText="取消" confirmLoading={busy}
    okButtonProps={{ htmlType: 'submit', form: 'leverage-settings', size: 'middle' }}
    cancelButtonProps={{ size: 'middle', disabled: busy }}>
    <Form id="leverage-settings" className="leverage-settings" onFinish={() => {
      setAttempted(true);
      void onSave(value, isCross);
    }}>
      <div className="leverage-mode">
        <span className="leverage-label" id="margin-mode-label">保证金模式</span>
        <Segmented block size="middle" aria-labelledby="margin-mode-label" disabled={busy}
          value={isCross ? 'cross' : 'isolated'} onChange={mode => setCross(mode === 'cross')}
          options={[{ value: 'cross', label: '全仓', disabled: onlyIsolated }, { value: 'isolated', label: '逐仓' }]} />
        <p className="leverage-hint">{modeHint}</p>
      </div>
      <div className="leverage-amount">
        <div className="leverage-amount-header">
          <label className="leverage-label" htmlFor="leverage-value">杠杆倍数</label>
          <InputNumber id="leverage-value" aria-label="杠杆倍数" size="middle" min={1} max={max} precision={0} controls={false}
            suffix="×" value={value} disabled={busy} onChange={next => {
              if (next !== null) setValue(Math.max(1, Math.min(next, max)));
            }} />
        </div>
        <Slider ariaLabelForHandle="杠杆" min={1} max={max} value={value} disabled={max <= 1 || busy} onChange={setValue}
          tooltip={{ formatter: amount => amount + '×' }} />
        <div className="leverage-range" aria-hidden="true"><span>1×</span>{max > 1 && <span>{max}×</span>}</div>
      </div>
      {needsAuthorization && <p className="leverage-hint">首次调整需在钱包签名，为当前浏览器会话授权交易。</p>}
      {attempted && !busy && error && <Alert type="error" showIcon title={error} />}
    </Form>
  </Modal>;
}
