import type { ThemeConfig } from 'antd';

export const buyTheme: ThemeConfig = {};
export const sellTheme: ThemeConfig = {
  token: {
    colorPrimary: '#fa7989', colorPrimaryHover: '#ffacbb', colorPrimaryActive: '#e9667b',
    colorPrimaryBorder: '#765063', colorPrimaryBorderHover: '#ef8298',
    controlOutline: '#fa798942', controlItemBgHover: '#30232d',
  },
  components: {
    Segmented: { itemHoverBg: '#30232d', itemHoverColor: '#ffacbb', itemActiveBg: '#3d2935' },
    Input: { activeShadow: '0 0 0 2px #fa798926' },
    InputNumber: { hoverBorderColor: '#ef8298', activeBorderColor: '#fa7989', activeShadow: '0 0 0 2px #fa798926' },
    Select: { optionActiveBg: '#30232d', optionSelectedBg: '#3d2935', optionSelectedColor: '#ffb9c5' },
    Slider: {
      railBg: '#422e3b', railHoverBg: '#5d3e4e', trackBg: '#fa7989', trackHoverBg: '#ffacbb', trackBgDisabled: '#573e4a',
      handleColor: '#fa7989', handleActiveColor: '#ffacbb', handleActiveOutlineColor: '#fa79892e',
      handleColorDisabled: '#886575', dotBorderColor: '#765063', dotActiveBorderColor: '#fa7989',
    },
    Tooltip: { colorBgSpotlight: '#3d2935' },
  },
};
