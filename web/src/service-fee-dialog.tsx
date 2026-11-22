import { lazy, Suspense, type ReactNode } from 'react';
import { serviceFeePercent } from './service-fee';
import type { ServiceFee } from './types';

const Modal = lazy(() => import('antd/es/modal'));

export function ServiceFeeDialog({ fee, prediction, onConfirm, onClose, children }: {
  fee: ServiceFee;
  prediction?: boolean;
  onConfirm: () => void;
  onClose: () => void;
  children?: ReactNode;
}) {
  const rate = serviceFeePercent(fee);
  return <Suspense fallback={null}>
    <Modal title="确认 Sprout 服务费" className={prediction ? 'service-fee-dialog prediction-service-fee-dialog' : 'service-fee-dialog'} open
      okText="确认并核验授权" cancelText="取消" onCancel={onClose} onOk={onConfirm}>
      <p>{prediction ? '卖出预测份额时，按实际成交金额收取 ' : '按实际成交金额收取 '}
        <strong>{rate}</strong>，基础交易费另计。未成交的部分免收 Sprout 服务费。</p>
      <p>本次申请的费率上限为 <strong>{rate}</strong>。已有足够授权时可直接确认。</p>
      <p>收款地址 <code className="service-fee-recipient">{fee.recipient}</code></p>
      {children}
    </Modal>
  </Suspense>;
}
