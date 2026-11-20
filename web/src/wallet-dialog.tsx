import { Alert, Button, Modal } from 'antd';
import { ChevronRight, ExternalLink, Wallet } from 'lucide-react';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { detectWallets, walletCatalog, walletConnectors, watchWalletConnectors, type WalletConnection, type WalletOption } from './wallet';
import { NETWORK_LABELS, type LiveMode } from './types';

export function WalletDialog({ mode, open, pending, error, onClose, onConnect }: {
  mode: LiveMode;
  open: boolean;
  pending?: string;
  error?: string;
  onClose: () => void;
  onConnect: (connection: WalletConnection) => void;
}) {
  const connectors = useSyncExternalStore(watchWalletConnectors, walletConnectors);
  const [options, setOptions] = useState<WalletOption[]>();

  useEffect(() => {
    if (open) window.dispatchEvent(new Event('eip6963:requestProvider'));
  }, [open]);

  useEffect(() => {
    if (!open) {
      setOptions(undefined);
      return;
    }
    let revision = 0;
    async function refresh() {
      const started = ++revision;
      const wallets = await detectWallets(connectors);
      if (started === revision) setOptions(wallets);
    }
    function rediscover() {
      window.dispatchEvent(new Event('eip6963:requestProvider'));
      void refresh();
    }
    void refresh();
    window.addEventListener('focus', rediscover);
    window.addEventListener('ethereum#initialized', rediscover);
    return () => {
      revision++;
      window.removeEventListener('focus', rediscover);
      window.removeEventListener('ethereum#initialized', rediscover);
    };
  }, [connectors, open]);

  const rows: readonly WalletOption[] = options ?? walletCatalog;

  return <Modal open={open} centered width={416} footer={null} onCancel={onClose}
    closable={!pending} keyboard={!pending} mask={{ closable: !pending, blur: false }}
    destroyOnHidden className="wallet-dialog" title="选择钱包">
    <p className="wallet-intro">选择钱包以查看 Sprout 上的{NETWORK_LABELS[mode]}链上交易账户。</p>
    <div className="wallet-options" aria-busy={!options}>
      {rows.map(({ id, name, icon, installUrl, connection }) => {
        const waiting = pending === connection?.connector.uid && Boolean(pending);
        const label = <span className="wallet-option-label">
          <span className="wallet-option-icon" aria-hidden>{icon ? <img alt="" src={icon} /> : <Wallet size={17} />}</span>
          <span className="wallet-option-name">{name}</span>
        </span>;
        if (connection) return <Button key={id} className="wallet-option" aria-label={name}
          data-installed="true" loading={waiting} disabled={Boolean(pending && !waiting)}
          onClick={() => onConnect(connection)}>
          {label}<span className="wallet-state wallet-installed">已安装</span><ChevronRight size={15} aria-hidden />
        </Button>;
        if (options && !pending) return <Button key={id} className="wallet-option" aria-label={'安装 ' + name}
          data-installed="false" href={installUrl} target="_blank" rel="noopener noreferrer">
          {label}<span className="wallet-state">未检测到</span><span className="wallet-install">安装 <ExternalLink size={12} aria-hidden /></span>
        </Button>;
        return <Button key={id} className="wallet-option" disabled>
          {label}<span className="wallet-state">{options ? '未检测到' : '检测中'}</span>
        </Button>;
      })}
    </div>
    {error && <Alert className="wallet-error" type="error" showIcon title={error} />}
  </Modal>;
}
