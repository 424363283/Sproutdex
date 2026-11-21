import { Coins, Droplet } from 'lucide-react';
import btcIcon from './coin-icons/btc.png';
import ethIcon from './coin-icons/eth.png';

export function EventAssetIcon({ symbol }: { symbol: string }) {
  const icon = symbol === 'BTC' ? btcIcon : symbol === 'ETH' ? ethIcon : undefined;
  const CommodityIcon = symbol === 'CL' ? Droplet : Coins;
  return <span className="token" data-coin={symbol.toLowerCase()} aria-hidden="true">
    {icon ? <img src={icon} alt="" /> : <CommodityIcon size="54%" />}
  </span>;
}
