use super::{Control, Result};
use std::{
    collections::{BTreeMap, BTreeSet},
    net::IpAddr,
    ptr::{addr_of, null_mut},
    slice,
};
use windows_sys::Win32::{
    Foundation::{ERROR_SUCCESS, GlobalFree},
    NetworkManagement::{
        IpHelper::{
            FreeMibTable, GetBestInterfaceEx, GetIfTable2, IF_TYPE_PPP, IF_TYPE_TUNNEL, MIB_IF_ROW2,
        },
        Ndis::IfOperStatusUp,
    },
    Networking::{
        WinHttp::{WINHTTP_CURRENT_USER_IE_PROXY_CONFIG, WinHttpGetIEProxyConfigForCurrentUser},
        WinSock::{
            AF_INET, AF_INET6, IN_ADDR, IN_ADDR_0, IN6_ADDR, IN6_ADDR_0, SOCKADDR_IN, SOCKADDR_IN6,
            SOCKADDR_INET,
        },
    },
};

fn interface_text(value: &[u16]) -> String {
    String::from_utf16_lossy(value.split(|&ch| ch == 0).next().unwrap_or_default())
}

fn tunnel_name(row: &MIB_IF_ROW2) -> Option<String> {
    let alias = interface_text(&row.Alias);
    let description = interface_text(&row.Description);
    let label = format!("{alias} {description}").to_ascii_lowercase();
    let tunnel = matches!(row.Type, IF_TYPE_PPP | IF_TYPE_TUNNEL)
        || [
            "wintun",
            "wireguard",
            "tap-windows",
            "openvpn",
            "tailscale",
            "zerotier",
            " vpn",
        ]
        .iter()
        .any(|name| label.contains(name));
    tunnel.then_some(if alias.is_empty() { description } else { alias })
}

fn active_interfaces() -> Option<BTreeMap<u32, Option<String>>> {
    let mut table = null_mut();
    // SAFETY: GetIfTable2 allocates a table freed with FreeMibTable.
    if unsafe { GetIfTable2(&mut table) } != ERROR_SUCCESS || table.is_null() {
        return None;
    }
    // SAFETY: Table is the first element of the variable-length array returned by Windows.
    // NumEntries defines its length and the rows are consumed before freeing the allocation.
    let interfaces = unsafe {
        let count = (*table).NumEntries as usize;
        if count == 0 {
            BTreeMap::new()
        } else {
            slice::from_raw_parts(addr_of!((*table).Table).cast::<MIB_IF_ROW2>(), count)
                .iter()
                .filter(|row| row.OperStatus == IfOperStatusUp)
                .map(|row| (row.InterfaceIndex, tunnel_name(row)))
                .collect()
        }
    };
    // SAFETY: table is the pointer allocated by GetIfTable2 and is no longer borrowed.
    unsafe { FreeMibTable(table.cast()) };
    Some(interfaces)
}

fn best_interface(ip: IpAddr) -> Option<u32> {
    let address = match ip {
        IpAddr::V4(ip) => SOCKADDR_INET {
            Ipv4: SOCKADDR_IN {
                sin_family: AF_INET,
                sin_addr: IN_ADDR {
                    S_un: IN_ADDR_0 {
                        S_addr: u32::from_ne_bytes(ip.octets()),
                    },
                },
                ..Default::default()
            },
        },
        IpAddr::V6(ip) => SOCKADDR_INET {
            Ipv6: SOCKADDR_IN6 {
                sin6_family: AF_INET6,
                sin6_addr: IN6_ADDR {
                    u: IN6_ADDR_0 { Byte: ip.octets() },
                },
                ..Default::default()
            },
        },
    };
    let mut index = 0;
    // SAFETY: address contains a SOCKADDR_IN or SOCKADDR_IN6 with the corresponding family.
    let status = unsafe { GetBestInterfaceEx(addr_of!(address).cast(), &mut index) };
    (status == ERROR_SUCCESS).then_some(index)
}

pub(super) fn route_warning(ips: &BTreeSet<IpAddr>, control: &Control) -> Result<Option<String>> {
    if ips.is_empty() {
        return Ok(None);
    }
    const UNKNOWN: &str = "部分候选 IP 的 Windows 路由无法确认，测速结果不一定代表直连。";
    control.check()?;
    let Some(interfaces) = active_interfaces() else {
        return Ok(Some(UNKNOWN.into()));
    };
    let mut incomplete = false;
    for ip in ips {
        control.check()?;
        match best_interface(*ip).and_then(|index| interfaces.get(&index)) {
            Some(Some(name)) => {
                return Ok(Some(format!(
                    "{ip} 的系统路由经过隧道接口 {name}（TUN/VPN），测速结果不一定代表直连。"
                )));
            }
            Some(None) => {}
            None => incomplete = true,
        }
    }
    Ok(incomplete.then(|| UNKNOWN.into()))
}

pub(super) fn unresolved_route_warning(control: &Control) -> Result<Option<String>> {
    control.check()?;
    let Some(interfaces) = active_interfaces() else {
        return Ok(Some("无法确认待解析的入口是否会经过 TUN/VPN。".into()));
    };
    Ok(interfaces.into_values().flatten().next().map(|name| {
        format!("Windows 存在活动隧道接口 {name}（TUN/VPN），待解析的入口可能经过隧道。")
    }))
}

pub(super) fn system_proxy_warning() -> Option<String> {
    let mut settings = WINHTTP_CURRENT_USER_IE_PROXY_CONFIG::default();
    // SAFETY: settings is a writable structure. WinHTTP allocates any returned strings.
    let success = unsafe { WinHttpGetIEProxyConfigForCurrentUser(&mut settings) } != 0;
    let configured = !settings.lpszProxy.is_null() || !settings.lpszAutoConfigUrl.is_null();
    for value in [
        settings.lpszProxy,
        settings.lpszAutoConfigUrl,
        settings.lpszProxyBypass,
    ] {
        if !value.is_null() {
            // SAFETY: WinHTTP specifies GlobalFree for each non-null output string.
            unsafe { GlobalFree(value.cast()) };
        }
    }
    if !success {
        return Some("无法确认 Windows 系统代理状态。".into());
    }
    configured.then(|| "Windows 已配置系统代理，订阅或测速流量可能经过代理。".into())
}
