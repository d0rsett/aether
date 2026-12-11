use aether_core::{Error, Result};
use aether_protocol::{DeviceId, Epoch, OwnerId, VaultId};
use reqwest::{blocking::Client, header, redirect::Policy, Method};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::json;
use std::{io::Read, time::Duration};
use zeroize::Zeroizing;

fn failure() -> Error {
    Error::Io("Не удалось связаться с сервером. Проверьте адрес, сертификат и соединение.".into())
}
pub fn address(raw: &str) -> Result<String> {
    let bad = || {
        Error::InvalidPath("Введите HTTPS-адрес сервера без пути и учётных данных. HTTP доступен только на этом компьютере.".into())
    };
    if raw.len() > 4096 || raw.chars().any(char::is_control) {
        return Err(bad());
    }
    let url = tauri::Url::parse(raw.trim()).map_err(|_| bad())?;
    let local = url.host_str().is_some_and(|host| {
        host == "localhost"
            || host
                .trim_matches(['[', ']'])
                .parse::<std::net::IpAddr>()
                .is_ok_and(|ip| ip.is_loopback())
    });
    if !(url.scheme() == "https" || url.scheme() == "http" && local)
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || !matches!(url.path(), "" | "/")
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(bad());
    }
    Ok(url.origin().ascii_serialization())
}
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteVault {
    pub id: VaultId,
    pub name: String,
    pub epoch: Epoch,
}
#[derive(Deserialize)]
struct Vaults {
    vaults: Vec<RemoteVault>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Login {
    identity: Identity,
    csrf_token: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Identity {
    owner_id: OwnerId,
    device_id: DeviceId,
}
pub fn verify_device(
    server: &str,
    secret: &str,
    owner: &OwnerId,
    device: &DeviceId,
) -> Result<bool> {
    let server = address(server)?;
    let client = Client::builder()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(20))
        .build()
        .map_err(|_| failure())?;
    let response = client
        .get(format!("{server}/api/auth/session"))
        .bearer_auth(secret)
        .send()
        .map_err(|_| failure())?;
    if matches!(response.status().as_u16(), 401 | 403 | 404) {
        return Ok(false);
    }
    let identity: Identity = decode(response)?;
    Ok(&identity.owner_id == owner && &identity.device_id == device)
}
#[derive(Deserialize)]
struct Grant {
    device: Device,
    token: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Device {
    id: DeviceId,
    browser: bool,
    revoked_at: Option<i64>,
}
pub struct Registration {
    pub owner: OwnerId,
    pub device: DeviceId,
    pub token: Zeroizing<String>,
    pub vault: RemoteVault,
}
pub struct Session {
    client: Client,
    server: String,
    cookie: Zeroizing<String>,
    csrf: Zeroizing<String>,
    pub owner: OwnerId,
}
fn token(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}
fn decode<T: DeserializeOwned>(mut response: reqwest::blocking::Response) -> Result<T> {
    if !response.status().is_success() {
        return Err(Error::Io(
            match response.status().as_u16() {
                401 | 403 => "Сервер отклонил вход или доступ. Проверьте имя и пароль.",
                429 => "Слишком много попыток. Подождите и повторите подключение.",
                _ => "Сервер не выполнил запрос. Повторите подключение позже.",
            }
            .into(),
        ));
    }
    let mut bytes = Zeroizing::new(Vec::new());
    response
        .by_ref()
        .take(262145)
        .read_to_end(&mut bytes)
        .map_err(|_| failure())?;
    if bytes.len() > 262144 {
        return Err(failure());
    }
    serde_json::from_slice(&bytes).map_err(|_| failure())
}
impl Session {
    pub fn login_saved(
        server: &str,
        username: &str,
        password: &str,
        remember: bool,
    ) -> Result<Self> {
        let password = if password.is_empty() {
            super::credentials::owner_get(server, username)?
                .ok_or_else(|| Error::Io("Введите пароль владельца сервера.".into()))?
        } else {
            Zeroizing::new(password.to_owned())
        };
        let session = Self::login(server, username, &password)?;
        if remember {
            if let Err(error) = super::credentials::owner_put(server, username, &password) {
                if session.logout().is_err() {
                    return Err(Error::Io("Не удалось сохранить пароль и завершить временную сессию. Проверьте системное хранилище секретов; сессия истечёт автоматически.".into()));
                }
                return Err(error);
            }
        }
        Ok(session)
    }
    pub fn create_vault(&self, id: &VaultId, name: &str) -> Result<RemoteVault> {
        decode(
            self.request(Method::POST, "/api/vaults")
                .json(&json!({"id":id,"name":name}))
                .send()
                .map_err(|_| failure())?,
        )
    }
    pub fn login(server: &str, username: &str, password: &str) -> Result<Self> {
        let server = address(server)?;
        if username.is_empty()
            || username.len() > 256
            || password.is_empty()
            || password.len() > 4096
        {
            return Err(Error::Io(
                "Введите имя пользователя и пароль владельца сервера.".into(),
            ));
        }
        let client = Client::builder()
            .redirect(Policy::none())
            .timeout(Duration::from_secs(20))
            .connect_timeout(Duration::from_secs(8))
            .build()
            .map_err(|_| failure())?;
        let response = client
            .post(format!("{server}/api/auth/login"))
            .header(header::ORIGIN, &server)
            .json(&json!({"username":username,"password":password}))
            .send()
            .map_err(|_| failure())?;
        let mut cookie = Zeroizing::new(String::new());
        for value in response.headers().get_all(header::SET_COOKIE) {
            let value = value
                .to_str()
                .map_err(|_| failure())?
                .split(';')
                .next()
                .ok_or_else(failure)?;
            if let Some(secret) = value.strip_prefix("__Host-aether_session=") {
                if !token(secret) || !cookie.is_empty() {
                    return Err(failure());
                }
                cookie.push_str(value);
            }
        }
        let login: Login = decode(response)?;
        let csrf = Zeroizing::new(login.csrf_token);
        if cookie.is_empty() || !token(&csrf) {
            return Err(failure());
        }
        Ok(Self {
            client,
            server,
            cookie,
            csrf,
            owner: login.identity.owner_id,
        })
    }
    fn request(&self, method: Method, path: &str) -> reqwest::blocking::RequestBuilder {
        self.client
            .request(method, format!("{}{path}", self.server))
            .header(header::ORIGIN, &self.server)
            .header(header::COOKIE, self.cookie.as_str())
            .header("X-CSRF-Token", self.csrf.as_str())
    }
    pub fn vaults(&self) -> Result<Vec<RemoteVault>> {
        let rows: Vaults = decode(
            self.request(Method::GET, "/api/vaults")
                .send()
                .map_err(|_| failure())?,
        )?;
        if rows.vaults.len() > 256 || rows.vaults.iter().any(|v| v.name.len() > 1024) {
            return Err(failure());
        }
        Ok(rows.vaults)
    }
    pub fn register(&self, vault_id: &VaultId, label: &str) -> Result<Registration> {
        let vault = self
            .vaults()?
            .into_iter()
            .find(|v| &v.id == vault_id)
            .ok_or_else(failure)?;
        if label.trim().is_empty() || label.len() > 128 {
            return Err(Error::Io(
                "Введите название устройства длиной до 128 байт.".into(),
            ));
        }
        let grant: Grant = decode(
            self.request(Method::POST, "/api/devices")
                .json(&json!({"label":label}))
                .send()
                .map_err(|_| failure())?,
        )?;
        let secret = Zeroizing::new(grant.token);
        if !token(&secret) || grant.device.browser || grant.device.revoked_at.is_some() {
            return Err(failure());
        }
        Ok(Registration {
            owner: self.owner.clone(),
            device: grant.device.id,
            token: secret,
            vault,
        })
    }
    pub fn revoke(&self, device: &DeviceId) -> Result<()> {
        let response = self
            .request(Method::DELETE, &format!("/api/devices/{}", device.as_str()))
            .send()
            .map_err(|_| failure())?;
        if response.status().as_u16() != 204 {
            return Err(failure());
        }
        Ok(())
    }
    pub fn logout(&self) -> Result<()> {
        let response = self
            .request(Method::POST, "/api/auth/logout")
            .send()
            .map_err(|_| failure())?;
        if response.status().as_u16() != 204 {
            return Err(failure());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn server_addresses_allow_private_https_but_reject_credential_leaks_and_remote_http() {
        for good in [
            "https://server.example.test",
            "https://192.168.1.2:8443/",
            "http://127.0.0.1:8080",
            "http://[::1]:8080",
        ] {
            assert!(address(good).is_ok(), "{good}");
        }
        for bad in [
            "http://192.168.1.2",
            "https://user:pass@server.test",
            "https://server.test/api",
            "https://server.test?token=x",
            "file:///tmp",
            "https://server.test#secret",
            "https://server.test\n",
        ] {
            assert!(address(bad).is_err(), "{bad}");
        }
    }
}
