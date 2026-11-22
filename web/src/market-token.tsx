import { Coins } from 'lucide-react';
import type { SymbolName } from './types';
import aaveIcon from './coin-icons/aave.png?no-inline';
import adaIcon from './coin-icons/ada.png?no-inline';
import avaxIcon from './coin-icons/avax.png?no-inline';
import bnbIcon from './coin-icons/bnb.png?no-inline';
import btcIcon from './coin-icons/btc.png?no-inline';
import dogeIcon from './coin-icons/doge.png?no-inline';
import ethIcon from './coin-icons/eth.png?no-inline';
import nearIcon from './coin-icons/near.png?no-inline';
import pumpIcon from './coin-icons/pump.png?no-inline';
import solIcon from './coin-icons/sol.png?no-inline';
import suiIcon from './coin-icons/sui.png?no-inline';

const coinIcons: Partial<Record<SymbolName, string>> = {
  AAVE: aaveIcon, ADA: adaIcon, AVAX: avaxIcon, BNB: bnbIcon, BTC: btcIcon, DOGE: dogeIcon,
  ETH: ethIcon, NEAR: nearIcon, PUMP: pumpIcon, SOL: solIcon, SUI: suiIcon,
};

export function MarketToken({ symbol }: { symbol: SymbolName }) {
  const icon = coinIcons[symbol];
  return <span className="token" data-coin={symbol.toLowerCase()} aria-hidden>
    {icon
      ? <img src={icon} alt="" loading="lazy" />
      : <Coins size={14} />}
  </span>;
}
